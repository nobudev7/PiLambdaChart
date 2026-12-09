"""
Unit tests for edge sensor profiles, render_config.py, and setup.sh.
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path

import yaml

EDGE_DIR = Path(__file__).resolve().parent.parent
EDGE_SRC = EDGE_DIR / "src"
if str(EDGE_SRC) not in sys.path:
    sys.path.insert(0, str(EDGE_SRC))

SCRIPTS_DIR = EDGE_DIR / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from agent import IoTAgent
from sensors import SENSOR_REGISTRY
from sensors.bh1750_sensor import Bh1750Sensor
from sensors.c4002_sensor import C4002Sensor
from sensors.sht40_sensor import Sht40Sensor

PROFILE_PATH = EDGE_DIR / "profiles" / "c4002-sht40-bh1750.yaml"
RENDER_HELPER = SCRIPTS_DIR / "render_config.py"
SETUP_SCRIPT = SCRIPTS_DIR / "setup.sh"


def test_modular_requirements_files() -> None:
    req_dir = EDGE_DIR / "requirements"
    expected_files = [
        "base.txt",
        "blinka.txt",
        "sht40.txt",
        "bh1750.txt",
        "dht.txt",
        "c4002.txt",
        "pir_motion.txt",
        "ultrasonic.txt",
        "rpi-gpio.txt",
        "lgpio.txt",
    ]
    for fname in expected_files:
        assert (req_dir / fname).exists(), f"Missing modular requirement file: {fname}"

    blinka_txt = (req_dir / "blinka.txt").read_text(encoding="utf-8")
    assert 'gpiod>=2.2.2,<3; sys_platform == "linux"' in blinka_txt

    for umbrella_name in ("requirements.txt", "requirements-lgpio.txt"):
        umbrella_text = (EDGE_DIR / umbrella_name).read_text(encoding="utf-8")
        refs = [
            line.split()[1]
            for line in umbrella_text.splitlines()
            if line.strip().startswith("-r ")
        ]
        assert refs, f"No -r includes found in {umbrella_name}"
        for ref in refs:
            assert (EDGE_DIR / ref).exists(), f"{umbrella_name} references missing {ref}"

    lgpio_umbrella = (EDGE_DIR / "requirements-lgpio.txt").read_text(encoding="utf-8")
    assert "requirements/lgpio.txt" in lgpio_umbrella
    assert "requirements/rpi-gpio.txt" not in lgpio_umbrella


def test_c4002_sht40_bh1750_profile_valid() -> None:
    assert PROFILE_PATH.exists()
    data = yaml.safe_load(PROFILE_PATH.read_text(encoding="utf-8"))
    assert "device_id" not in data
    assert "aws" not in data

    sensors = data["sensors"]
    assert len(sensors) == 3

    metric_ids = set()
    for sensor in sensors:
        assert sensor["type"] in SENSOR_REGISTRY
        for m_cfg in sensor["metrics"].values():
            metric_ids.add(m_cfg["metric_id"])

    assert metric_ids == {1, 2, 3, 6, 7, 8, 9}


def test_render_config_inspect() -> None:
    res_json = subprocess.run(
        [sys.executable, str(RENDER_HELPER), "inspect", "--file", str(PROFILE_PATH)],
        capture_output=True,
        text=True,
        check=True,
    )
    info = json.loads(res_json.stdout)
    assert info["sensor_types"] == ["sht40", "bh1750", "c4002"]
    assert info["needs_i2c"] is True
    assert info["needs_uart"] is True
    assert info["needs_gpio"] is False
    assert info["needs_blinka"] is True
    assert info["i2c_addresses"] == ["44", "23"]
    assert info["serial_ports"] == ["/dev/serial0"]
    assert info["requirement_files"] == [
        "requirements/base.txt",
        "requirements/sht40.txt",
        "requirements/bh1750.txt",
        "requirements/c4002.txt",
    ]
    assert info["apt_packages"] == ["python3-venv", "python3-pip", "git", "i2c-tools", "libgpiod-dev"]

    res_shell = subprocess.run(
        [sys.executable, str(RENDER_HELPER), "inspect", "--file", str(PROFILE_PATH), "--shell"],
        capture_output=True,
        text=True,
        check=True,
    )
    assert "NEEDS_I2C=true" in res_shell.stdout
    assert "NEEDS_UART=true" in res_shell.stdout
    assert "NEEDS_GPIO=false" in res_shell.stdout
    assert "NEEDS_BLINKA=true" in res_shell.stdout
    assert "I2C_ADDRESSES='44 23'" in res_shell.stdout
    assert (
        "REQUIREMENT_FILES='requirements/base.txt requirements/sht40.txt requirements/bh1750.txt requirements/c4002.txt'"
        in res_shell.stdout
    )
    assert "APT_PACKAGES='python3-venv python3-pip git i2c-tools libgpiod-dev'" in res_shell.stdout


def test_render_config_inspect_minimal_profiles() -> None:
    with tempfile.TemporaryDirectory() as tmpdir:
        pir_profile = Path(tmpdir) / "pir.yaml"
        pir_profile.write_text(
            yaml.safe_dump({"sensors": [{"type": "pir_motion", "pin": 23}]}),
            encoding="utf-8",
        )

        res_pi4 = subprocess.run(
            [sys.executable, str(RENDER_HELPER), "inspect", "--file", str(pir_profile)],
            capture_output=True,
            text=True,
            check=True,
        )
        info_pi4 = json.loads(res_pi4.stdout)
        assert info_pi4["needs_i2c"] is False
        assert info_pi4["needs_blinka"] is False
        assert info_pi4["needs_gpio"] is True
        assert info_pi4["requirement_files"] == [
            "requirements/base.txt",
            "requirements/pir_motion.txt",
            "requirements/rpi-gpio.txt",
        ]
        assert info_pi4["apt_packages"] == ["python3-venv", "python3-pip", "git"]

        res_pi5 = subprocess.run(
            [sys.executable, str(RENDER_HELPER), "inspect", "--file", str(pir_profile), "--pi5"],
            capture_output=True,
            text=True,
            check=True,
        )
        info_pi5 = json.loads(res_pi5.stdout)
        assert info_pi5["requirement_files"] == [
            "requirements/base.txt",
            "requirements/pir_motion.txt",
            "requirements/lgpio.txt",
        ]

        ultra_profile = Path(tmpdir) / "ultra.yaml"
        ultra_profile.write_text(
            yaml.safe_dump({"sensors": [{"type": "ultrasonic", "trig_pin": 18, "echo_pin": 24}]}),
            encoding="utf-8",
        )
        res_ultra = subprocess.run(
            [sys.executable, str(RENDER_HELPER), "inspect", "--file", str(ultra_profile)],
            capture_output=True,
            text=True,
            check=True,
        )
        info_ultra = json.loads(res_ultra.stdout)
        assert info_ultra["needs_i2c"] is False
        assert info_ultra["needs_blinka"] is False
        assert info_ultra["requirement_files"] == [
            "requirements/base.txt",
            "requirements/ultrasonic.txt",
        ]


def test_render_config_generate_and_agent_load() -> None:
    with tempfile.TemporaryDirectory() as tmpdir:
        out_cfg = Path(tmpdir) / "config.yaml"
        subprocess.run(
            [
                sys.executable,
                str(RENDER_HELPER),
                "generate",
                "--profile",
                str(PROFILE_PATH),
                "--output",
                str(out_cfg),
                "--device-id",
                "4",
                "--region",
                "us-east-2",
                "--aws-profile",
                "pilambdachart",
                "--simulation",
            ],
            capture_output=True,
            text=True,
            check=True,
        )

        generated = yaml.safe_load(out_cfg.read_text(encoding="utf-8"))
        assert generated["device_id"] == 4
        assert generated["aws"]["region"] == "us-east-2"
        assert generated["aws"]["profile"] == "pilambdachart"
        assert generated["aws"]["telemetry_table"] == "IoT_Telemetry"
        assert generated["aws"]["enabled"] is False
        assert all(s["simulation"] is True for s in generated["sensors"])

        agent = IoTAgent(config_path=str(out_cfg), dry_run_override=True)
        agent.load_config()
        agent.setup_components()
        assert agent.device_id == 4
        assert [type(s) for s in agent.sensors] == [Sht40Sensor, Bh1750Sensor, C4002Sensor]


def test_render_service_unit() -> None:
    res_default = subprocess.run(
        [
            sys.executable,
            str(RENDER_HELPER),
            "render-service",
            "--user",
            "nobu",
            "--group",
            "staff",
            "--edge-dir",
            "/home/nobu/PiLambdaChart/edge",
            "--output",
            "-",
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    unit = res_default.stdout
    assert "User=nobu\n" in unit
    assert "Group=staff\n" in unit
    assert "WorkingDirectory=/home/nobu/PiLambdaChart/edge\n" in unit
    assert "ExecStart=/home/nobu/PiLambdaChart/edge/pienv/bin/python src/agent.py\n" in unit
    assert "# Environment=DEVICE_ID=1\n" in unit
    assert "# Environment=AWS_REGION=us-east-2\n" in unit
    assert "# Environment=AWS_PROFILE=pilambdachart\n" in unit

    res_profile = subprocess.run(
        [
            sys.executable,
            str(RENDER_HELPER),
            "render-service",
            "--user",
            "nobu",
            "--group",
            "nobu",
            "--edge-dir",
            "/home/nobu/PiLambdaChart/edge",
            "--aws-profile",
            "pilambdachart",
            "--output",
            "-",
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    assert "\nEnvironment=AWS_PROFILE=pilambdachart\n" in res_profile.stdout


def test_setup_sh_syntax_and_help() -> None:
    subprocess.run(["bash", "-n", str(SETUP_SCRIPT)], check=True)
    res = subprocess.run([str(SETUP_SCRIPT), "--help"], capture_output=True, text=True, check=True)
    for flag in ("--profile", "--device-id", "--region", "--check", "--force-config"):
        assert flag in res.stdout


if __name__ == "__main__":
    test_modular_requirements_files()
    test_c4002_sht40_bh1750_profile_valid()
    test_render_config_inspect()
    test_render_config_inspect_minimal_profiles()
    test_render_config_generate_and_agent_load()
    test_render_service_unit()
    test_setup_sh_syntax_and_help()
    print("All edge setup tests passed successfully!")
