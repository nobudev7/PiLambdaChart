# PiLambdaChart Edge Client

This folder contains the Python telemetry agent running on Raspberry Pi edge devices. It collects environmental data from attached hardware sensors asynchronously and uploads it to AWS DynamoDB.

## Folder Structure
*   `config.yaml.example`: Configuration template for device IDs, AWS regions, and active sensor plugins. Copy to `config.yaml` to configure locally.
*   `src/agent.py`: Main event loop daemon managing asynchronous sensor reading tasks and DynamoDB uploading queues.
*   `src/put_datapoint.py`: Optional standalone CLI to upload a single data point to DynamoDB without running the full agent.
*   `src/sensors/`: Decoupled sensor driver plugins:
    *   `base_sensor.py`: Abstract Base Class (`BaseSensor`) for all sensor plugins.
    *   `dht_sensor.py`: Driver for DHT11 and DHT22 Temperature/Humidity sensors.
    *   `sht40_sensor.py`: Driver for Sensirion SHT40 I2C Temperature/Humidity sensors.
    *   `bh1750_sensor.py`: Driver for BH1750 ambient light lux sensors.
    *   `pir_motion.py`: Driver for PIR Motion sensors, counting motion events over interval windows.
    *   `ultrasonic.py`: Driver for HC-SR04 ultrasonic sensors measuring water/fluid levels.
    *   `c4002_sensor.py`: Driver for DFRobot C4002 24GHz mmWave radar measuring 1-min aggregated occupancy, distance, motion, and ambient light.
*   `src/uploaders/`: Upload target drivers:
    *   `dynamodb.py`: Decoupled AWS DynamoDB uploader formatting keys (`{DeviceID}#{MetricID}#{UTCYear}`) and executing async batch uploads.
*   `requirements/`: Modular per-sensor requirement files (`base.txt`, `blinka.txt`, `sht40.txt`, `bh1750.txt`, `dht.txt`, `c4002.txt`, `pir_motion.txt`, `ultrasonic.txt`, `rpi-gpio.txt`, `lgpio.txt`).
*   `requirements.txt`: Umbrella dependencies for all sensors on Raspberry Pi 1–4 / Zero (`RPi.GPIO`).
*   `requirements-lgpio.txt`: Umbrella dependencies for all sensors on Raspberry Pi 5 (`lgpio`).
*   `pilambdachart-agent.service`: `systemd` service unit template for automated background execution on boot.
*   `profiles/`: Reusable, secret-free sensor configuration templates (e.g., `c4002-sht40-bh1750.yaml`).
*   `scripts/`: Helper and setup scripts:
    *   `setup.sh`: Idempotent Raspberry Pi setup and health-check script.
    *   `render_config.py`: Generates `config.yaml` and `systemd` unit files from profiles.
    *   `upload_latest.sh`: Helper to upload the latest reading from a CSV file.
*   `sensor_check/`: Standalone Python scripts to test sensor hardware functionality and pin connections (`dht.py`, `sht40.py`, `bh1750.py`, `motion.py`, `motion-count.py`, `motion-level.py`, `c4002-aggregator.py`, `c4002-calibrator.py`).
*   `I2C_SETUP.md`: Detailed hardware wiring, configuration, and verification guide for the I2C interface (BH1750 & SHT40 sensors).
*   `AWS_IAM_SETUP.md`: Step-by-step guide for retrieving Terraform IAM credentials and configuring `~/.aws/credentials` and named AWS profiles on the Raspberry Pi.

---

## System Architecture

The PiLambdaChart Edge Client is built on a modular, decoupled, and event-driven architecture designed to ensure stable sensor reading and resilient database uploads even under intermittent network connectivity:

1. **Decoupled Sensor Interface & Registry**:
   * All hardware sensors inherit from the `BaseSensor` abstract class in `base_sensor.py`, separating physical driver implementation from agent operational logic.
   * `sensors/__init__.py` exposes a centralized registry mapping sensor configuration strings in `config.yaml` to their respective Python driver classes.

2. **Asynchronous Sensor Driver Plugins**:
   * **DHT Sensor** (`dht_sensor.py`): Gathers temperature and humidity. Uses `asyncio.to_thread` to execute blocking sensor library calls without stalling the main event loop.
   * **SHT40 Sensor** (`sht40_sensor.py`): Gathers temperature and humidity over the I2C bus using `adafruit-circuitpython-sht4x` and `asyncio.to_thread`.
   * **BH1750 Sensor** (`bh1750_sensor.py`): Collects ambient light lux readings via I2C bus.
   * **PIR Motion Sensor** (`pir_motion.py`): Hooks into hardware GPIO interrupts to accumulate motion trigger counts over interval windows.
   * **Ultrasonic Sensor** (`ultrasonic.py`): Measures fluid/water levels.
   * **C4002 mmWave Radar** (`c4002_sensor.py`): Samples human presence, distance, peak motion energy, and ambient light at 1 Hz and computes clean 1-minute windowed aggregations.
   * *Hardware Simulation Fallback*: All drivers feature an automatic fallback to simulation/mock telemetry data if physical GPIO libraries fail to load (e.g., when running on standard laptops/desktops).

3. **Database Uploader Integration**:
   * **DynamoDB Uploader** (`dynamodb.py`): Formats partition keys (`{DeviceID}#{MetricID}#{UTCYear}`) and sort keys (`ISO-8601 UTC timestamp`) for time-series querying. Supports local dry-run logging when AWS uploads are disabled.

4. **Asynchronous Daemon Agent**:
   * **Core Orchestration** (`agent.py`): Spawns independent `asyncio` tasks for each configured sensor based on their respective polling intervals. Telemetry points are placed into a thread-safe `asyncio.Queue`.
   * A background worker task consumes the queue and handles uploads. If internet connectivity drops, failed uploads are buffered in a memory-capped retry queue and automatically flushed once connectivity is restored.

---

## Production Deployment on Raspberry Pi

### Quick Setup (Automated Script — Recommended)

If you pre-configure **hostname**, **username**, **Wi-Fi**, and your **SSH key** in **Raspberry Pi Imager's OS Customisation** screen when flashing the SD card, the Pi boots straight onto Wi-Fi ready for SSH.

#### Remote One-Command Setup via SSH

From your workstation, run:

```bash
ssh -t <user>@pihost.local 'sudo apt-get update && sudo apt-get install -y git && git clone https://github.com/nobudev7/PiLambdaChart.git && cd PiLambdaChart/edge && ./scripts/setup.sh --profile profiles/c4002-sht40-bh1750.yaml --device-id 4 --region us-east-2'
```

**Optional — Pass AWS credentials directly from Terraform outputs** (skipping the key prompt):

```bash
KEY_ID="$(terraform -chdir=infrastructure output -raw client_access_key_id)"
SECRET_KEY="$(terraform -chdir=infrastructure output -raw client_secret_access_key)"
ssh -t <user>@pihost.local "sudo apt-get update && sudo apt-get install -y git && git clone https://github.com/nobudev7/PiLambdaChart.git && cd PiLambdaChart/edge && AWS_ACCESS_KEY_ID='$KEY_ID' AWS_SECRET_ACCESS_KEY='$SECRET_KEY' ./scripts/setup.sh --profile profiles/c4002-sht40-bh1750.yaml --device-id 4 --region us-east-2"
unset KEY_ID SECRET_KEY
```
*(Note: Passing secrets inline makes them briefly visible in the process list on shared machines; for shared hosts, let `setup.sh` prompt interactively or run `ssh` without inline secrets.)*

What to expect:
- **`ssh -t` is required**: Allocates a pseudo-TTY so `setup.sh` can prompt interactively for your AWS access keys (hidden input) and the reboot confirmation (and for `sudo` password if needed).
- **`apt-get install -y git` first**: Raspberry Pi OS Lite does not always pre-install `git`.
- **No manual setup is needed after reboot**: `setup.sh` already enabled `pilambdachart-agent.service`, so telemetry uploads start automatically once the Pi finishes rebooting with I2C, UART, and `i2c`/`dialout` groups active.
- **Optional post-reboot verification** (~30–60 seconds after reboot):
  ```bash
  ssh -t <user>@pihost.local 'cd ~/PiLambdaChart/edge && ./scripts/setup.sh --check'
  ```
- **Optional C4002 room calibration**: If the C4002 mmWave radar is mounted in a new location, run [`c4002-calibrator.py`](#c4002-environmental-calibration-c4002-calibratorpy) once (stop `pilambdachart-agent` briefly while calibrating, then start it again).

#### Or Run Directly on the Pi (Sparse Checkout)

If you are already logged into the Pi and only want to check out the `edge/` folder:

1. **Clone the `edge` folder**:
   ```bash
   git clone --filter=blob:none --no-checkout https://github.com/nobudev7/PiLambdaChart.git
   cd PiLambdaChart
   git sparse-checkout init --cone
   git sparse-checkout set edge
   git checkout main
   cd edge
   ```

2. **Run the setup script** with a sensor profile from [`profiles/`](profiles/) and your Device ID / AWS region:
   ```bash
   ./scripts/setup.sh --profile profiles/c4002-sht40-bh1750.yaml --device-id 4 --region us-east-2
   ```
   This single idempotent script:
   - Installs only the `apt` and Python packages required by the chosen sensor profile into `pienv` (e.g., `i2c-tools`, `libgpiod-dev`, and `gpiod` for Blinka sensors, and `lgpio` vs `RPi.GPIO` only when GPIO sensors are configured).
   - Enables I2C / UART (and disables the serial login console) via `raspi-config`, and adds your user to `i2c` / `dialout` / `gpio` groups as needed by the profile.
   - Generates `config.yaml` (preserving an existing one unless `--force-config` is passed).
   - Prompts for AWS access keys (or reads `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`) and writes `~/.aws/credentials` and `~/.aws/config` with `chmod 600` (use `--aws-profile <name>` for named profiles or `--skip-aws` to configure later).
   - Installs and enables `/etc/systemd/system/pilambdachart-agent.service` with your actual Linux username and paths (avoiding `status=217/USER`).

3. **Reboot if prompted, then verify**:
   ```bash
   ./scripts/setup.sh --check
   ```
   `--check` runs read-only checks on `pienv`, `config.yaml`, I2C bus addresses (`i2cdetect`), `/dev/serial0`, AWS STS identity, `systemd` status, and a dry-run smoke test.

---

### Manual Step-by-Step Setup

Follow these steps if you prefer to configure each component manually:

1. **Clone repository** (or use `sparse-checkout` for the `edge` folder only):
   ```bash
   git clone --filter=blob:none --no-checkout https://github.com/nobudev7/PiLambdaChart.git
   cd PiLambdaChart
   git sparse-checkout init --cone
   git sparse-checkout set edge
   git checkout main
   cd edge
   ```

2. **Create and activate virtual environment (`pienv`)**:
   Running Python scripts inside a virtual environment (`venv`) is **mandatory** on modern Raspberry Pi OS releases (Debian Bookworm / PEP 668) to isolate dependencies and avoid modifying the system Python environment.
   ```bash
   python3 -m venv pienv
   source pienv/bin/activate
   ```

3. **Install hardware dependencies** matching your Pi model (or install only the modules in [`requirements/`](requirements/) needed by your sensors):

   | Raspberry Pi Model | OS | Backend | Command (all sensors) |
   | :--- | :--- | :--- | :--- |
   | **Pi 1, 2, 3, 4, Zero, Zero 2 W** | Debian Bullseye or earlier | `RPi.GPIO` | `pip install -r requirements.txt` |
   | **Pi 5** | Debian Bookworm | `lgpio` | `pip install -r requirements-lgpio.txt` |

   *(Example for a minimal SHT40 + BH1750 + C4002 install without GPIO libraries: `pip install -r requirements/base.txt -r requirements/sht40.txt -r requirements/bh1750.txt -r requirements/c4002.txt`.)*

4. **Enable Hardware Interfaces**:
   - **I2C (BH1750 Ambient Light & SHT40 Temp/Humidity)**: I2C is disabled by default on Raspberry Pi OS and must be enabled. See [`I2C_SETUP.md`](I2C_SETUP.md) for enabling commands, pinouts, and `i2cdetect` verification.
   - **UART Serial (C4002 mmWave Radar)**: The C4002 communicates via `/dev/serial0` (GPIO 14 TX, GPIO 15 RX). The UART hardware port must be **enabled**, and the Linux **serial login shell must be disabled** so the OS does not intercept or transmit console messages over the sensor's UART pins:
     ```bash
     sudo raspi-config nonint do_serial_hw 0
     sudo raspi-config nonint do_serial_cons 1
     sudo reboot
     ```
     *(Interactive alternative: run `sudo raspi-config` $\rightarrow$ **Interface Options** $\rightarrow$ **Serial Port** $\rightarrow$ Login shell: **\<No\>** $\rightarrow$ Hardware enabled: **\<Yes\>**, then reboot.)*

5. **Verify attached sensors locally**:
   Before starting the daemon, run the standalone diagnostic script(s) for your attached sensors (and calibrate C4002 if present). See [Hardware Diagnostic Checks (`sensor_check/`)](#hardware-diagnostic-checks-sensor_check) below.

6. **Configure AWS Credentials**:
   Retrieve the edge IAM user's access keys from Terraform outputs and save them to `~/.aws/credentials` and `~/.aws/config` under the Linux user that will run the agent. See the complete walkthrough in [`AWS_IAM_SETUP.md`](AWS_IAM_SETUP.md).

7. **Configure production sensors (`config.yaml`) & fleet overrides**:
   ```bash
   cp config.yaml.example config.yaml
   ```
   Edit `config.yaml` to set `device_id`, `aws.region`, `aws.enabled: true`, `simulation: false`, and list your attached sensors.
   - **Security**: Never commit configurations containing sensitive credentials or account IDs. `edge/config.yaml` is gitignored by default.
   - **Runtime Environment Overrides**: Any of the following environment variables override `config.yaml` dynamically across a multi-Pi fleet:
     - `DEVICE_ID`: Device ID integer (e.g. `DEVICE_ID=2`)
     - `AWS_REGION`: AWS Region string (e.g. `AWS_REGION=us-east-2`)
     - `AWS_PROFILE`: Named AWS profile from `~/.aws/credentials` (e.g. `AWS_PROFILE=pilambdachart`)
     - `AWS_TELEMETRY_TABLE`: DynamoDB table name (e.g. `AWS_TELEMETRY_TABLE=IoT_Telemetry`)
     - `AWS_ENABLED`: Live AWS uploading toggle (`true` / `false`)

   > [!IMPORTANT]
   > If you run the agent as a `systemd` service (see [Running as a `systemd` Service](#running-as-a-systemd-service) below), you **must also edit** `/etc/systemd/system/pilambdachart-agent.service` to match your Raspberry Pi's Linux username, paths, and `Environment=` settings (`DEVICE_ID`, `AWS_REGION`, and `AWS_ENABLED` in the service file override `config.yaml`).

8. **Run the agent**:
   Verify foreground execution first:
   ```bash
   python src/agent.py
   ```
   Once readings and DynamoDB uploads are confirmed, press `Ctrl+C` and configure automatic startup via `systemd` below.

---

## Running as a `systemd` Service

Running as a `systemd` service ensures automatic startup on boot, auto-restart on failure, and central logging via `journald`.

### Step 1 — Copy and Edit the Service Unit

Copy [`pilambdachart-agent.service`](pilambdachart-agent.service) to `/etc/systemd/system/` and edit the installed copy (so the git-tracked template stays clean):

```bash
sudo cp pilambdachart-agent.service /etc/systemd/system/
sudo nano /etc/systemd/system/pilambdachart-agent.service
```

**Required edits in `/etc/systemd/system/pilambdachart-agent.service`:**

| Directive | Template Default | What to Change It To |
| :--- | :--- | :--- |
| `User=` & `Group=` | `pi` / `pi` | Your actual Linux username and primary group (`whoami` and `id -gn`). Modern Raspberry Pi OS images no longer create a `pi` user by default; leaving `pi` causes `systemd` to fail with `status=217/USER` (`Failed to determine user credentials: No such process`). |
| `WorkingDirectory=` | `/home/pi/PiLambdaChart/edge` | Absolute path to your `edge/` directory (e.g. `/home/<user>/PiLambdaChart/edge`). |
| `ExecStart=` | `/home/pi/PiLambdaChart/edge/pienv/bin/python src/agent.py` | Absolute path to your `pienv` virtual environment's `python` binary. |
| `Environment=` | `DEVICE_ID=1`, `AWS_REGION=us-east-1`, `AWS_ENABLED=true` | Update to match your device ID and AWS region, or comment these lines out to use the values from `config.yaml` (environment variables take precedence over `config.yaml`). |

> [!NOTE]
> The configured `User=` must belong to the `i2c` and `dialout` groups to access I2C (BH1750, SHT40) and UART (C4002) sensors (e.g. `sudo usermod -aG i2c,dialout $USER`, then reboot).

Reload `systemd` to pick up your changes:

```bash
sudo systemctl daemon-reload
```

### Step 2 — Enable and Start

```bash
sudo systemctl enable pilambdachart-agent
sudo systemctl start pilambdachart-agent
sudo systemctl status pilambdachart-agent
```

### Viewing Logs

```bash
# Live tail
journalctl -u pilambdachart-agent -f

# Last 100 lines
journalctl -u pilambdachart-agent -n 100
```

---

## Hardware Diagnostic Checks (`sensor_check/`)

Standalone diagnostic scripts are available in `sensor_check/` to test sensors and verify GPIO/I2C/UART connections independently before starting the agent daemon:

| Script | Target Sensor | Notes / Usage |
| :--- | :--- | :--- |
| `sensor_check/dht.py` | DHT11 / DHT22 | Temperature & humidity (default: GPIO 24; supports `--pin`, `--type`) |
| `sensor_check/sht40.py` | SHT40 | Temperature & humidity over I2C (default: `0x44`; supports `--address`, `--interval`, `--mode`; see [`I2C_SETUP.md`](I2C_SETUP.md)) |
| `sensor_check/bh1750.py` | BH1750 | Ambient light over I2C (see [`I2C_SETUP.md`](I2C_SETUP.md)) |
| `sensor_check/motion.py` | PIR Motion | Real-time motion detection (default: GPIO 23; supports `--pin`) |
| `sensor_check/motion-count.py` | PIR Motion | Counts triggers in windows (default: GPIO 23; supports `--pin`, `--interval`) |
| `sensor_check/motion-level.py` | PIR Motion | Counts HIGH states in windows (default: GPIO 23; supports `--pin`, `--interval`) |
| `sensor_check/c4002-aggregator.py` | C4002 mmWave Radar | 1 Hz UART sampling with windowed aggregations |
| `sensor_check/c4002-calibrator.py` | C4002 mmWave Radar | Automated environmental background noise calibration |

### C4002 mmWave Radar Diagnostic (`c4002-aggregator.py`)

```bash
# Test C4002 with default stealth mode (onboard LEDs OFF, 60s aggregation window)
python sensor_check/c4002-aggregator.py

# Quick 10-second test window with onboard LEDs turned ON
python sensor_check/c4002-aggregator.py --interval 10 --led-on

# Explicitly ensure onboard LEDs are turned OFF (dark/stealth mode)
python sensor_check/c4002-aggregator.py --led-off
```

> [!IMPORTANT]
> The C4002 requires UART hardware enabled, the serial login shell disabled (see Step 4 of [Production Deployment on Raspberry Pi](#production-deployment-on-raspberry-pi)), and `c4002-python` installed (included in `requirements.txt`, or `pip install c4002-python`).

### C4002 Environmental Calibration (`c4002-calibrator.py`)

Runs the C4002's automated background noise calibration to measure stationary radar reflections in an empty room (such as walls, monitors, curtains, or fans) and set dynamic noise thresholds that prevent false presence detections. Run this once after mounting or moving the sensor: start the script, leave the room during the countdown (`--delay`, default `10s`), and keep the room unoccupied while it measures background noise (`--duration`, default `30s`, minimum `15s`).

```bash
# Run automated background noise calibration (10s exit delay + 30s measurement)
python sensor_check/c4002-calibrator.py

# Custom delay and duration (minimum duration is 15s)
python sensor_check/c4002-calibrator.py --delay 15 --duration 45
```

### BH1750 Ambient Light Diagnostic (`bh1750.py`)

```bash
# Read light intensity in Lux continuously
python sensor_check/bh1750.py
```

### SHT40 Temperature & Humidity Diagnostic (`sht40.py`)

```bash
# Read temperature and relative humidity continuously (default address 0x44, 2.0s interval)
python sensor_check/sht40.py

# Custom I2C address, polling interval, and measurement mode
python sensor_check/sht40.py --address 0x45 --interval 5 --mode NOHEAT_MEDPRECISION
```

> [!IMPORTANT]
> The BH1750 and SHT40 sensors require the I2C interface to be enabled on your Raspberry Pi. For detailed setup, wiring, and verification instructions, see [`I2C_SETUP.md`](I2C_SETUP.md).

---

## Local Development & Simulation

The agent features automatic hardware fallback. If run on a non-Raspberry Pi machine, or if `simulation: true` is configured in `config.yaml`, it generates simulated measurements and logs them to stdout instead of failing.

### Running with Mock Telemetry

1. **Create and activate virtual environment**:
   ```bash
   python3 -m venv pienv
   source pienv/bin/activate
   ```
   *(Windows: `pienv\Scripts\activate`)*

2. **Install requirements**:
   ```bash
   pip install -r requirements.txt
   ```
   *(On non-Raspberry Pi desktop machines, install `Mock.GPIO` if `RPi.GPIO` compilation is skipped: `pip install Mock.GPIO`)*

3. **Initialize local configuration**:
   ```bash
   cp config.yaml.example config.yaml
   ```

4. **Start agent in dry-run mode**:
   ```bash
   python src/agent.py --dry-run
   ```

---

## Single Data Point Upload (`put_datapoint.py`)

An optional standalone CLI for uploading a single data point to DynamoDB without running the full agent. Useful for manual data injection, testing, or scripted one-shot uploads.

### Usage

```bash
python src/put_datapoint.py --timestamp <TIMESTAMP> --value <VALUE> --device-id <ID> --metric-id <ID> [options]
```

### Required Arguments

| Argument | Description |
| :--- | :--- |
| `--timestamp` | ISO-8601 timestamp (e.g. `2026-08-04T20:30:00Z`, `2026-08-04T16:30:00-04:00`) or `now` |
| `--value` | Numeric value of the data point |
| `--metric-id` | Metric ID (integer) |
| `--device-id` | Device ID (integer). Falls back to `DEVICE_ID` env or `config.yaml` |

### Optional Arguments

| Argument | Env Variable | Config Key | Default |
| :--- | :--- | :--- | :--- |
| `--region` | `AWS_REGION` | `aws.region` | `us-east-1` |
| `--profile` | `AWS_PROFILE` | `aws.profile` | *(none)* |
| `--table` | `AWS_TELEMETRY_TABLE` | `aws.telemetry_table` | `IoT_Telemetry` |
| `--config` | — | — | `edge/config.yaml` (if exists) |
| `--dry-run` | — | `aws.enabled: false` | off |

### Examples

```bash
# Upload a temperature reading with explicit device ID
python src/put_datapoint.py --timestamp "2026-08-04T20:30:00Z" --value 23.5 --device-id 2 --metric-id 1

# Use current UTC time
python src/put_datapoint.py --timestamp now --value 42.0 --device-id 2 --metric-id 3

# Device ID from environment variable, dry-run mode
DEVICE_ID=2 python src/put_datapoint.py --timestamp now --value 18.7 --metric-id 1 --dry-run

# Use a specific AWS profile
python src/put_datapoint.py --timestamp now --value 65.2 --device-id 2 --metric-id 2 --profile pilambdachart
```

### Output

- **Success:** `OK 2#1#2026 2026-08-04T20:30:00Z 23.5` (exit code 0)
- **Dry run:** `[DRY-RUN] OK 2#1#2026 2026-08-04T20:30:00Z 23.5` (exit code 0)
- **Failure:** Error message to stderr (exit code 1)
