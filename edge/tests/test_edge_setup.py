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
    assert info["i2c_addresses"] == ["44", "23"]
    assert info["serial_ports"] == ["/dev/serial0"]

    res_shell = subprocess.run(
        [sys.executable, str(RENDER_HELPER), "inspect", "--file", str(PROFILE_PATH), "--shell"],
        capture_output=True,
        text=True,
        check=True,
    )
    assert "NEEDS_I2C=true" in res_shell.stdout
    assert "NEEDS_UART=true" in res_shell.stdout
    assert "NEEDS_GPIO=false" in res_shell.stdout
    assert "I2C_ADDRESSES='44 23'" in res_shell.stdout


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
    test_c4002_sht40_bh1750_profile_valid()
    test_render_config_inspect()
    test_render_config_generate_and_agent_load()
    test_render_service_unit()
    test_setup_sh_syntax_and_help()
    print("All edge setup tests passed successfully!")
