#!/usr/bin/env python3
"""
Helper CLI for PiLambdaChart edge setup:
  - inspect:        Extract hardware interface requirements and settings from a profile or config.yaml
  - generate:       Render edge/config.yaml from a sensor profile template
  - render-service: Render a systemd unit file for the target user, paths, and venv
"""

from __future__ import annotations

import argparse
import copy
import json
import shlex
import sys
from pathlib import Path
from typing import Any, Dict, List

import yaml

I2C_SENSOR_TYPES = {"sht40", "bh1750"}
UART_SENSOR_TYPES = {"c4002"}
GPIO_SENSOR_TYPES = {"dht22", "dht11", "pir_motion", "ultrasonic"}
BLINKA_SENSOR_TYPES = {"sht40", "bh1750", "dht22", "dht11"}

SENSOR_REQUIREMENT_FILES = {
    "sht40": "requirements/sht40.txt",
    "bh1750": "requirements/bh1750.txt",
    "dht22": "requirements/dht.txt",
    "dht11": "requirements/dht.txt",
    "c4002": "requirements/c4002.txt",
    "pir_motion": "requirements/pir_motion.txt",
    "ultrasonic": "requirements/ultrasonic.txt",
}


def _parse_i2c_hex(value: Any, default_hex: str) -> str:
    """Normalize an int or hex/dec string I2C address to 2-digit lowercase hex."""
    if value is None:
        return default_hex
    if isinstance(value, bool):
        raise ValueError(f"Invalid I2C address: {value!r}")
    if isinstance(value, int):
        addr = value
    elif isinstance(value, str):
        addr = int(value.strip(), 0)
    else:
        raise ValueError(f"Unsupported I2C address type: {type(value).__name__}")
    if not (0x03 <= addr <= 0x77):
        raise ValueError(f"I2C address 0x{addr:02x} out of valid 7-bit range (0x03..0x77)")
    return f"{addr:02x}"


def _dedupe(items: List[str]) -> List[str]:
    seen = set()
    result = []
    for item in items:
        if item not in seen:
            seen.add(item)
            result.append(item)
    return result


def inspect_yaml(file_path: Path, is_pi5: bool = False) -> Dict[str, Any]:
    """Inspect a profile or config.yaml and summarize hardware, packages, & AWS metadata."""
    if not file_path.exists():
        raise FileNotFoundError(f"YAML file not found: {file_path}")

    with file_path.open("r", encoding="utf-8") as fh:
        data = yaml.safe_load(fh) or {}
    if not isinstance(data, dict):
        raise ValueError(f"Expected mapping at root of {file_path}")

    sensors = data.get("sensors") or []
    if not isinstance(sensors, list):
        raise ValueError(f"Expected 'sensors' list in {file_path}")

    sensor_types: List[str] = []
    i2c_addresses: List[str] = []
    serial_ports: List[str] = []

    for sensor in sensors:
        if not isinstance(sensor, dict):
            continue
        stype = str(sensor.get("type", "")).strip().lower()
        if not stype:
            continue
        sensor_types.append(stype)

        if stype == "sht40":
            raw_addr = sensor.get("address", sensor.get("i2c_address"))
            i2c_addresses.append(_parse_i2c_hex(raw_addr, "44"))
        elif stype == "bh1750":
            raw_addr = sensor.get("address", sensor.get("i2c_address"))
            i2c_addresses.append(_parse_i2c_hex(raw_addr, "23"))
        elif stype == "c4002":
            port = str(sensor.get("port", "/dev/serial0")).strip() or "/dev/serial0"
            serial_ports.append(port)

    deduped_types = _dedupe(sensor_types)
    type_set = set(deduped_types)
    needs_i2c = bool(type_set & I2C_SENSOR_TYPES)
    needs_uart = bool(type_set & UART_SENSOR_TYPES)
    needs_gpio = bool(type_set & GPIO_SENSOR_TYPES)
    needs_blinka = bool(type_set & BLINKA_SENSOR_TYPES)

    requirement_files = ["requirements/base.txt"]
    for stype in deduped_types:
        req_file = SENSOR_REQUIREMENT_FILES.get(stype)
        if req_file:
            requirement_files.append(req_file)
    if "pir_motion" in type_set:
        requirement_files.append("requirements/lgpio.txt" if is_pi5 else "requirements/rpi-gpio.txt")

    apt_packages = ["python3-venv", "python3-pip", "git"]
    if needs_i2c:
        apt_packages.append("i2c-tools")
    if needs_blinka:
        apt_packages.append("libgpiod-dev")

    aws_cfg = data.get("aws") if isinstance(data.get("aws"), dict) else {}

    return {
        "sensor_types": deduped_types,
        "needs_i2c": needs_i2c,
        "needs_uart": needs_uart,
        "needs_gpio": needs_gpio,
        "needs_blinka": needs_blinka,
        "i2c_addresses": _dedupe(i2c_addresses),
        "serial_ports": _dedupe(serial_ports),
        "requirement_files": _dedupe(requirement_files),
        "apt_packages": _dedupe(apt_packages),
        "device_id": data.get("device_id"),
        "aws_region": aws_cfg.get("region"),
        "aws_profile": aws_cfg.get("profile"),
        "aws_enabled": aws_cfg.get("enabled"),
    }


def generate_config(
    profile_path: Path,
    output_path: Path,
    device_id: int,
    region: str,
    table: str = "IoT_Telemetry",
    aws_profile: str | None = None,
    simulation: bool = False,
) -> None:
    """Render an edge/config.yaml file from a sensor profile template."""
    if device_id <= 0:
        raise ValueError(f"--device-id must be a positive integer, got {device_id}")
    if not profile_path.exists():
        raise FileNotFoundError(f"Profile file not found: {profile_path}")

    with profile_path.open("r", encoding="utf-8") as fh:
        profile_data = yaml.safe_load(fh) or {}
    if not isinstance(profile_data, dict):
        raise ValueError(f"Expected mapping at root of profile {profile_path}")

    raw_sensors = profile_data.get("sensors")
    if not isinstance(raw_sensors, list) or not raw_sensors:
        raise ValueError(f"Profile {profile_path} must define a non-empty 'sensors' list")

    sensors = []
    for entry in raw_sensors:
        if not isinstance(entry, dict) or not entry.get("type"):
            raise ValueError(f"Each sensor entry in {profile_path} must be a mapping with 'type'")
        cloned = copy.deepcopy(entry)
        cloned["simulation"] = bool(simulation)
        sensors.append(cloned)

    aws_block: Dict[str, Any] = {"region": region}
    if aws_profile:
        aws_block["profile"] = aws_profile
    aws_block["telemetry_table"] = table
    aws_block["enabled"] = not simulation

    logging_block = copy.deepcopy(profile_data.get("logging"))
    if not isinstance(logging_block, dict):
        logging_block = {"telemetry_summary": True}
    else:
        logging_block.setdefault("telemetry_summary", True)

    rendered = {
        "device_id": int(device_id),
        "aws": aws_block,
        "logging": logging_block,
        "sensors": sensors,
    }

    output_path.parent.mkdir(parents=True, exist_ok=True)
    header = (
        f"# PiLambdaChart Edge Agent Configuration\n"
        f"# Generated from profile: {profile_path.name}\n\n"
    )
    body = yaml.safe_dump(rendered, sort_keys=False, default_flow_style=False)
    output_path.write_text(header + body, encoding="utf-8")


def render_service(
    user: str,
    group: str,
    edge_dir: str,
    venv_name: str = "pienv",
    aws_profile: str | None = None,
) -> str:
    """Render a systemd unit file for pilambdachart-agent."""
    user = user.strip()
    group = group.strip()
    edge_dir_clean = edge_dir.rstrip("/")
    if not user or not group or not edge_dir_clean:
        raise ValueError("user, group, and edge_dir must all be non-empty")

    python_bin = f"{edge_dir_clean}/{venv_name}/bin/python"
    if aws_profile:
        aws_profile_line = f"Environment=AWS_PROFILE={aws_profile}"
    else:
        aws_profile_line = "# Environment=AWS_PROFILE=pilambdachart"

    return (
        "# PiLambdaChart Edge Agent — systemd service unit\n"
        "# Generated by edge/scripts/setup.sh\n\n"
        "[Unit]\n"
        "Description=PiLambdaChart Edge IoT Telemetry Agent\n"
        "Documentation=https://github.com/nobudev7/PiLambdaChart\n"
        "After=network-online.target\n"
        "Wants=network-online.target\n\n"
        "[Service]\n"
        "Type=simple\n"
        f"User={user}\n"
        f"Group={group}\n"
        f"WorkingDirectory={edge_dir_clean}\n"
        f"ExecStart={python_bin} src/agent.py\n\n"
        "# Keep DEVICE_ID / AWS_REGION / AWS_ENABLED in config.yaml as the single source of truth.\n"
        "# Uncomment below only if you intentionally want systemd to override config.yaml:\n"
        "# Environment=DEVICE_ID=1\n"
        "# Environment=AWS_REGION=us-east-2\n"
        "# Environment=AWS_ENABLED=true\n"
        f"{aws_profile_line}\n\n"
        "Restart=on-failure\n"
        "RestartSec=10s\n"
        "TimeoutStopSec=15\n\n"
        "StandardOutput=journal\n"
        "StandardError=journal\n"
        "SyslogIdentifier=pilambdachart-agent\n\n"
        "[Install]\n"
        "WantedBy=multi-user.target\n"
    )


def _format_shell(info: Dict[str, Any]) -> str:
    lines = [
        f"SENSOR_TYPES={shlex.quote(' '.join(info['sensor_types']))}",
        f"NEEDS_I2C={'true' if info['needs_i2c'] else 'false'}",
        f"NEEDS_UART={'true' if info['needs_uart'] else 'false'}",
        f"NEEDS_GPIO={'true' if info['needs_gpio'] else 'false'}",
        f"NEEDS_BLINKA={'true' if info['needs_blinka'] else 'false'}",
        f"I2C_ADDRESSES={shlex.quote(' '.join(info['i2c_addresses']))}",
        f"SERIAL_PORTS={shlex.quote(' '.join(info['serial_ports']))}",
        f"REQUIREMENT_FILES={shlex.quote(' '.join(info['requirement_files']))}",
        f"APT_PACKAGES={shlex.quote(' '.join(info['apt_packages']))}",
        f"CFG_DEVICE_ID={shlex.quote('' if info['device_id'] is None else str(info['device_id']))}",
        f"CFG_AWS_REGION={shlex.quote(info['aws_region'] or '')}",
        f"CFG_AWS_PROFILE={shlex.quote(info['aws_profile'] or '')}",
        f"CFG_AWS_ENABLED={shlex.quote('' if info['aws_enabled'] is None else str(info['aws_enabled']).lower())}",
    ]
    return "\n".join(lines)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Helper CLI for inspecting profiles, generating config.yaml, and rendering systemd units."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_inspect = sub.add_parser("inspect", help="Inspect a profile or config.yaml file")
    p_inspect.add_argument("--file", required=True, help="Path to profile or config.yaml")
    p_inspect.add_argument("--pi5", action="store_true", help="Select Raspberry Pi 5 (lgpio) requirement files")
    p_inspect.add_argument("--shell", action="store_true", help="Emit shell-evaluable KEY=VALUE lines")

    p_gen = sub.add_parser("generate", help="Generate config.yaml from a profile")
    p_gen.add_argument("--profile", required=True, help="Path to sensor profile YAML")
    p_gen.add_argument("--output", required=True, help="Output config.yaml path")
    p_gen.add_argument("--device-id", required=True, type=int, help="Numeric device ID")
    p_gen.add_argument("--region", required=True, help="AWS region (e.g. us-east-2)")
    p_gen.add_argument("--table", default="IoT_Telemetry", help="DynamoDB telemetry table name")
    p_gen.add_argument("--aws-profile", default=None, help="Optional named AWS CLI profile")
    p_gen.add_argument("--simulation", action="store_true", help="Enable simulation mode (disables AWS upload)")

    p_svc = sub.add_parser("render-service", help="Render systemd service unit")
    p_svc.add_argument("--user", required=True, help="Linux username to run the service")
    p_svc.add_argument("--group", required=True, help="Linux primary group to run the service")
    p_svc.add_argument("--edge-dir", required=True, help="Absolute path to edge/ directory")
    p_svc.add_argument("--venv-name", default="pienv", help="Virtual environment directory name (default: pienv)")
    p_svc.add_argument("--aws-profile", default=None, help="Optional named AWS profile for Environment=AWS_PROFILE")
    p_svc.add_argument("--output", required=True, help="Output file path or '-' for stdout")

    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()

    if args.command == "inspect":
        info = inspect_yaml(Path(args.file), is_pi5=args.pi5)
        if args.shell:
            print(_format_shell(info))
        else:
            print(json.dumps(info, indent=2))
        return 0

    if args.command == "generate":
        generate_config(
            profile_path=Path(args.profile),
            output_path=Path(args.output),
            device_id=args.device_id,
            region=args.region,
            table=args.table,
            aws_profile=args.aws_profile,
            simulation=args.simulation,
        )
        return 0

    if args.command == "render-service":
        unit_text = render_service(
            user=args.user,
            group=args.group,
            edge_dir=args.edge_dir,
            venv_name=args.venv_name,
            aws_profile=args.aws_profile,
        )
        if args.output == "-":
            sys.stdout.write(unit_text)
        else:
            out_path = Path(args.output)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(unit_text, encoding="utf-8")
        return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
