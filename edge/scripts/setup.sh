#!/usr/bin/env bash
# setup.sh — Idempotent Raspberry Pi setup and health-check script for PiLambdaChart Edge Client.
#
# Usage:
#   ./scripts/setup.sh --profile profiles/c4002-sht40-bh1750.yaml --device-id 4 --region us-east-2
#   ./scripts/setup.sh --check

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
EDGE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
RENDER_HELPER="$EDGE_DIR/scripts/render_config.py"
SERVICE_PATH="/etc/systemd/system/pilambdachart-agent.service"
VENV_DIR="$EDGE_DIR/pienv"

PROFILE_ARG=""
DEVICE_ID=""
AWS_REGION="us-east-1"
AWS_PROFILE=""
TELEMETRY_TABLE="IoT_Telemetry"
TARGET_USER=""
FORCE_CONFIG=0
SKIP_APT=0
SKIP_AWS=0
SKIP_SERVICE=0
NO_REBOOT=0
CHECK_ONLY=0
REBOOT_REQUIRED=0

PASS_COUNT=0
WARN_COUNT=0
FAIL_COUNT=0

usage() {
    cat <<'EOF'
PiLambdaChart Edge Client Setup & Health Check

Usage:
  ./scripts/setup.sh --profile <path> --device-id <int> [options]
  ./scripts/setup.sh --check [--user <linux-user>]

Setup Options:
  --profile <path>       Sensor profile YAML (relative to CWD or edge/)
  --device-id <int>      Numeric PiLambdaChart Device ID (required for setup)
  --region <region>      AWS region for DynamoDB uploads (default: us-east-1)
  --aws-profile <name>   Optional named AWS profile (default: uses [default])
  --table <name>         DynamoDB telemetry table (default: IoT_Telemetry)
  --user <linux-user>    Linux user to own pienv/AWS creds/service (default: current user)
  --force-config         Back up existing edge/config.yaml and regenerate from profile
  --skip-apt             Skip apt package installation
  --skip-aws             Skip ~/.aws/credentials and ~/.aws/config setup
  --skip-service         Skip systemd service installation
  --no-reboot            Do not prompt to reboot when interface/group changes need a reboot

Diagnostics:
  --check                Run read-only hardware, config, AWS, and systemd health checks
  -h, --help             Show this help message and exit
EOF
}

log_info()  { echo "[INFO]  $*"; }
log_warn()  { echo "[WARN]  $*"; }
log_err()   { echo "[ERROR] $*" >&2; }

record_pass() {
    PASS_COUNT=$((PASS_COUNT + 1))
    echo "[PASS]  $*"
}

record_warn() {
    WARN_COUNT=$((WARN_COUNT + 1))
    echo "[WARN]  $*"
}

record_fail() {
    FAIL_COUNT=$((FAIL_COUNT + 1))
    echo "[FAIL]  $*"
}

while [ $# -gt 0 ]; do
    case "$1" in
        --profile)
            PROFILE_ARG="${2:?Missing value for --profile}"
            shift 2
            ;;
        --device-id)
            DEVICE_ID="${2:?Missing value for --device-id}"
            shift 2
            ;;
        --region)
            AWS_REGION="${2:?Missing value for --region}"
            shift 2
            ;;
        --aws-profile)
            AWS_PROFILE="${2:?Missing value for --aws-profile}"
            shift 2
            ;;
        --table)
            TELEMETRY_TABLE="${2:?Missing value for --table}"
            shift 2
            ;;
        --user)
            TARGET_USER="${2:?Missing value for --user}"
            shift 2
            ;;
        --force-config)
            FORCE_CONFIG=1
            shift
            ;;
        --skip-apt)
            SKIP_APT=1
            shift
            ;;
        --skip-aws)
            SKIP_AWS=1
            shift
            ;;
        --skip-service)
            SKIP_SERVICE=1
            shift
            ;;
        --no-reboot)
            NO_REBOOT=1
            shift
            ;;
        --check)
            CHECK_ONLY=1
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            log_err "Unknown option: $1"
            usage >&2
            exit 1
            ;;
    esac
done

resolve_target_user() {
    if [ -z "$TARGET_USER" ]; then
        if [ -n "${SUDO_USER:-}" ] && [ "${SUDO_USER}" != "root" ]; then
            TARGET_USER="$SUDO_USER"
        else
            TARGET_USER="$(id -un)"
        fi
    fi

    if [ "$TARGET_USER" = "root" ]; then
        log_err "Refusing to configure the edge agent as 'root'. Run as your normal Pi user or pass --user <username>."
        exit 1
    fi

    if ! id "$TARGET_USER" >/dev/null 2>&1; then
        log_err "Linux user '$TARGET_USER' does not exist."
        exit 1
    fi

    TARGET_GROUP="$(id -gn "$TARGET_USER")"
    if command -v getent >/dev/null 2>&1; then
        TARGET_HOME="$(getent passwd "$TARGET_USER" | cut -d: -f6)"
    else
        TARGET_HOME="$(eval echo "~$TARGET_USER")"
    fi
}

run_privileged() {
    if [ "$(id -u)" -eq 0 ]; then
        "$@"
    else
        sudo "$@"
    fi
}

run_as_target_user() {
    if [ "$(id -un)" = "$TARGET_USER" ]; then
        "$@"
    else
        sudo -u "$TARGET_USER" -H "$@"
    fi
}

resolve_profile_path() {
    local raw="$1"
    if [ -f "$raw" ]; then
        cd "$(dirname "$raw")" && printf "%s/%s\n" "$(pwd)" "$(basename "$raw")"
    elif [ -f "$EDGE_DIR/$raw" ]; then
        cd "$(dirname "$EDGE_DIR/$raw")" && printf "%s/%s\n" "$(pwd)" "$(basename "$raw")"
    else
        return 1
    fi
}

detect_pi5() {
    if [ -r /proc/device-tree/model ] && grep -q "Raspberry Pi 5" /proc/device-tree/model 2>/dev/null; then
        return 0
    fi
    return 1
}

install_apt_packages() {
    if [ "$SKIP_APT" -eq 1 ]; then
        log_info "Skipping apt package installation (--skip-apt)."
        return
    fi
    if ! command -v apt-get >/dev/null 2>&1; then
        log_warn "apt-get not found; skipping system package installation."
        return
    fi

    local missing=()
    local pkg
    for pkg in "$@"; do
        if ! dpkg -s "$pkg" >/dev/null 2>&1; then
            missing+=("$pkg")
        fi
    done

    if [ "${#missing[@]}" -eq 0 ]; then
        log_info "System packages already installed: $*"
    else
        log_info "Installing missing system packages: ${missing[*]}"
        run_privileged apt-get update
        run_privileged apt-get install -y "${missing[@]}"
    fi
}

ensure_virtualenv_base() {
    if [ ! -x "$VENV_DIR/bin/python" ]; then
        log_info "Creating virtual environment at $VENV_DIR..."
        run_as_target_user python3 -m venv "$VENV_DIR"
    else
        log_info "Virtual environment already exists at $VENV_DIR."
    fi

    log_info "Installing base Python dependencies from requirements/base.txt..."
    run_as_target_user "$VENV_DIR/bin/pip" install --upgrade pip >/dev/null
    run_as_target_user "$VENV_DIR/bin/pip" install -r "$EDGE_DIR/requirements/base.txt"
}

install_profile_requirements() {
    local pip_args=()
    local req_rel
    for req_rel in $REQUIREMENT_FILES; do
        pip_args+=(-r "$EDGE_DIR/$req_rel")
    done

    log_info "Installing profile Python dependencies: $REQUIREMENT_FILES"
    run_as_target_user "$VENV_DIR/bin/pip" install "${pip_args[@]}"
}

configure_interfaces() {
    if ! command -v raspi-config >/dev/null 2>&1; then
        log_warn "raspi-config not found; skipping automated I2C/UART interface configuration."
        return
    fi

    if [ "$NEEDS_I2C" = "true" ]; then
        local i2c_state
        i2c_state="$(run_privileged raspi-config nonint get_i2c 2>/dev/null || echo 1)"
        if [ "$i2c_state" != "0" ]; then
            log_info "Enabling I2C interface via raspi-config..."
            run_privileged raspi-config nonint do_i2c 0
            if [ ! -e /dev/i2c-1 ]; then
                REBOOT_REQUIRED=1
            fi
        else
            log_info "I2C interface already enabled."
        fi
    fi

    if [ "$NEEDS_UART" = "true" ]; then
        local hw_state cons_state
        hw_state="$(run_privileged raspi-config nonint get_serial_hw 2>/dev/null || echo 1)"
        cons_state="$(run_privileged raspi-config nonint get_serial_cons 2>/dev/null || echo 0)"
        if [ "$hw_state" != "0" ] || [ "$cons_state" != "1" ]; then
            log_info "Enabling UART hardware port and disabling serial login console..."
            run_privileged raspi-config nonint do_serial_hw 0
            run_privileged raspi-config nonint do_serial_cons 1
            REBOOT_REQUIRED=1
        else
            log_info "UART serial interface already configured."
        fi
    fi
}

ensure_group_membership() {
    local grp="$1"
    if ! getent group "$grp" >/dev/null 2>&1; then
        return
    fi
    if id -nG "$TARGET_USER" | tr ' ' '\n' | grep -qx "$grp"; then
        log_info "User '$TARGET_USER' is already in group '$grp'."
    else
        log_info "Adding user '$TARGET_USER' to group '$grp'..."
        run_privileged usermod -aG "$grp" "$TARGET_USER"
        REBOOT_REQUIRED=1
    fi
}

configure_groups() {
    if [ "$NEEDS_I2C" = "true" ]; then
        ensure_group_membership "i2c"
    fi
    if [ "$NEEDS_UART" = "true" ]; then
        ensure_group_membership "dialout"
    fi
    if [ "$NEEDS_GPIO" = "true" ]; then
        ensure_group_membership "gpio"
    fi
}

setup_config_yaml() {
    local config_path="$EDGE_DIR/config.yaml"
    if [ -f "$config_path" ] && [ "$FORCE_CONFIG" -eq 0 ]; then
        log_info "Existing $config_path found; preserving it (use --force-config to regenerate)."
        return
    fi

    if [ -f "$config_path" ] && [ "$FORCE_CONFIG" -eq 1 ]; then
        local backup_path="${config_path}.bak.$(date +%Y%m%d%H%M%S)"
        log_info "Backing up existing config.yaml to $backup_path"
        run_as_target_user cp "$config_path" "$backup_path"
    fi

    local gen_args=(
        generate
        --profile "$PROFILE_PATH"
        --output "$config_path"
        --device-id "$DEVICE_ID"
        --region "$AWS_REGION"
        --table "$TELEMETRY_TABLE"
    )
    if [ -n "$AWS_PROFILE" ]; then
        gen_args+=(--aws-profile "$AWS_PROFILE")
    fi

    log_info "Generating $config_path from $(basename "$PROFILE_PATH")..."
    run_as_target_user "$VENV_DIR/bin/python" "$RENDER_HELPER" "${gen_args[@]}"
}

setup_aws_credentials() {
    if [ "$SKIP_AWS" -eq 1 ]; then
        log_info "Skipping AWS credential setup (--skip-aws)."
        return
    fi

    local aws_dir="$TARGET_HOME/.aws"
    local creds_file="$aws_dir/credentials"
    local cfg_file="$aws_dir/config"
    local cred_section="${AWS_PROFILE:-default}"
    local cfg_section="default"
    if [ -n "$AWS_PROFILE" ]; then
        cfg_section="profile $AWS_PROFILE"
    fi

    if [ -f "$creds_file" ] && grep -qE "^\[${cred_section}\][[:space:]]*$" "$creds_file"; then
        log_info "AWS credentials section [$cred_section] already exists in $creds_file."
        return
    fi

    local key_id="${AWS_ACCESS_KEY_ID:-}"
    local secret_key="${AWS_SECRET_ACCESS_KEY:-}"

    if [ -z "$key_id" ] || [ -z "$secret_key" ]; then
        if [ -t 0 ]; then
            echo ""
            log_info "Configuring AWS credentials for profile [$cred_section] (from 'terraform output' in infrastructure/)."
            read -r -p "AWS Access Key ID (leave blank to skip): " key_id
            if [ -n "$key_id" ]; then
                read -r -s -p "AWS Secret Access Key: " secret_key
                echo ""
            fi
        else
            log_warn "Non-interactive shell and AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY unset; skipping AWS credentials. See edge/AWS_IAM_SETUP.md."
            return
        fi
    fi

    if [ -z "$key_id" ] || [ -z "$secret_key" ]; then
        log_warn "AWS credentials not entered; skipping. Configure $creds_file later per edge/AWS_IAM_SETUP.md."
        return
    fi

    run_as_target_user mkdir -p "$aws_dir"
    run_as_target_user "$VENV_DIR/bin/python" - "$creds_file" "$cfg_file" "$cred_section" "$cfg_section" "$key_id" "$secret_key" "$AWS_REGION" <<'PY'
import configparser
import sys
from pathlib import Path

creds_path, cfg_path, cred_sec, cfg_sec, key_id, secret_key, region = sys.argv[1:]

creds = configparser.RawConfigParser()
if Path(creds_path).exists():
    creds.read(creds_path, encoding="utf-8")
creds[cred_sec] = {
    "aws_access_key_id": key_id,
    "aws_secret_access_key": secret_key,
}
with open(creds_path, "w", encoding="utf-8") as fh:
    creds.write(fh)

cfg = configparser.RawConfigParser()
if Path(cfg_path).exists():
    cfg.read(cfg_path, encoding="utf-8")
cfg[cfg_sec] = {"region": region}
with open(cfg_path, "w", encoding="utf-8") as fh:
    cfg.write(fh)
PY
    run_as_target_user chmod 600 "$creds_file" "$cfg_file"
    log_info "Saved AWS credentials [$cred_section] and config [$cfg_section] (chmod 600)."
}

setup_systemd_service() {
    if [ "$SKIP_SERVICE" -eq 1 ]; then
        log_info "Skipping systemd service installation (--skip-service)."
        return
    fi
    if ! command -v systemctl >/dev/null 2>&1; then
        log_warn "systemctl not found; skipping systemd unit installation."
        return
    fi

    local svc_args=(
        render-service
        --user "$TARGET_USER"
        --group "$TARGET_GROUP"
        --edge-dir "$EDGE_DIR"
        --venv-name "pienv"
        --output -
    )
    if [ -n "$AWS_PROFILE" ]; then
        svc_args+=(--aws-profile "$AWS_PROFILE")
    fi

    log_info "Installing $SERVICE_PATH for User=$TARGET_USER Group=$TARGET_GROUP..."
    "$VENV_DIR/bin/python" "$RENDER_HELPER" "${svc_args[@]}" | run_privileged tee "$SERVICE_PATH" >/dev/null
    run_privileged chmod 644 "$SERVICE_PATH"
    run_privileged systemctl daemon-reload
    run_privileged systemctl enable pilambdachart-agent

    if [ "$REBOOT_REQUIRED" -eq 0 ]; then
        log_info "Restarting pilambdachart-agent service..."
        run_privileged systemctl restart pilambdachart-agent
    else
        log_info "Service enabled; deferring service start until after reboot so new interfaces/groups take effect."
    fi
}

run_check() {
    echo ""
    echo "=========================================================="
    echo "       PiLambdaChart Edge Client Health Check"
    echo "=========================================================="

    # 1. Virtualenv check
    if [ -x "$VENV_DIR/bin/python" ]; then
        record_pass "Virtualenv found: $VENV_DIR/bin/python"
    else
        record_fail "Virtualenv missing: $VENV_DIR/bin/python"
        echo "----------------------------------------------------------"
        echo "Summary: Passed=$PASS_COUNT Warnings=$WARN_COUNT Failed=$FAIL_COUNT"
        return 1
    fi

    # 2. config.yaml inspection
    local config_path="$EDGE_DIR/config.yaml"
    if [ ! -f "$config_path" ]; then
        record_fail "Missing $config_path"
        echo "----------------------------------------------------------"
        echo "Summary: Passed=$PASS_COUNT Warnings=$WARN_COUNT Failed=$FAIL_COUNT"
        return 1
    fi

    local inspect_out
    if ! inspect_out="$("$VENV_DIR/bin/python" "$RENDER_HELPER" inspect --file "$config_path" --shell)"; then
        record_fail "Failed to parse $config_path"
        echo "----------------------------------------------------------"
        echo "Summary: Passed=$PASS_COUNT Warnings=$WARN_COUNT Failed=$FAIL_COUNT"
        return 1
    fi
    eval "$inspect_out"
    record_pass "Parsed $config_path (device_id=${CFG_DEVICE_ID:-unset}, sensors: ${SENSOR_TYPES:-none})"

    # 3. Python library imports for configured sensors
    local import_err
    if import_err="$("$VENV_DIR/bin/python" - "$SENSOR_TYPES" <<'PY' 2>&1
import importlib
import sys

types = set(sys.argv[1].split())
required = ["yaml", "boto3"]
if types & {"sht40", "bh1750", "dht22", "dht11"} and sys.platform.startswith("linux"):
    required.append("gpiod")
if "sht40" in types:
    required.extend(["board", "adafruit_sht4x"])
if "bh1750" in types:
    required.extend(["board", "adafruit_bh1750"])
if "c4002" in types:
    required.append("c4002")
if types & {"dht22", "dht11"}:
    required.extend(["board", "adafruit_dht"])
if "pir_motion" in types:
    required.append("gpiozero")
if "ultrasonic" in types:
    required.append("RPi.GPIO")

# Preserve order while deduplicating shared modules (e.g. board across sht40 & bh1750)
required = list(dict.fromkeys(required))

missing = []
for mod in required:
    try:
        importlib.import_module(mod)
    except Exception as exc:
        missing.append(f"{mod} ({exc})")

if missing:
    print(", ".join(missing))
    sys.exit(1)
PY
)"; then
        record_pass "Required Python sensor packages import cleanly"
    else
        record_fail "Missing/broken Python packages in pienv: $import_err"
    fi

    # 4. I2C checks
    if [ "$NEEDS_I2C" = "true" ]; then
        if [ -e /dev/i2c-1 ]; then
            record_pass "/dev/i2c-1 device node present"
        else
            record_fail "/dev/i2c-1 missing (enable I2C and reboot)"
        fi

        if id -nG "$TARGET_USER" | tr ' ' '\n' | grep -qx "i2c"; then
            record_pass "User '$TARGET_USER' belongs to group 'i2c'"
        else
            record_fail "User '$TARGET_USER' is not in group 'i2c'"
        fi

        if command -v i2cdetect >/dev/null 2>&1 && [ -e /dev/i2c-1 ]; then
            local i2c_scan
            if i2c_scan="$(run_privileged i2cdetect -y 1 2>/dev/null)"; then
                local addr
                for addr in $I2C_ADDRESSES; do
                    if printf "%s\n" "$i2c_scan" | grep -qiE "(^|[[:space:]])${addr}([[:space:]]|$)"; then
                        record_pass "I2C address 0x${addr} detected on bus 1"
                    else
                        record_fail "Expected I2C address 0x${addr} not detected on bus 1"
                    fi
                done
            else
                record_warn "Unable to run i2cdetect -y 1"
            fi
        fi
    fi

    # 5. UART checks
    if [ "$NEEDS_UART" = "true" ]; then
        local port
        for port in $SERIAL_PORTS; do
            if [ -e "$port" ]; then
                record_pass "UART device node present: $port"
            else
                record_fail "UART device node missing: $port (enable serial hardware and reboot)"
            fi
        done

        if id -nG "$TARGET_USER" | tr ' ' '\n' | grep -qx "dialout"; then
            record_pass "User '$TARGET_USER' belongs to group 'dialout'"
        else
            record_fail "User '$TARGET_USER' is not in group 'dialout'"
        fi
    fi

    # 6. AWS credentials check
    if [ "$CFG_AWS_ENABLED" = "false" ]; then
        record_warn "aws.enabled is false in config.yaml; skipping live AWS credential check"
    else
        local creds_file="$TARGET_HOME/.aws/credentials"
        if [ -f "$creds_file" ]; then
            local perms
            perms="$(stat -c '%a' "$creds_file" 2>/dev/null || stat -f '%Lp' "$creds_file" 2>/dev/null || echo "unknown")"
            if [ "$perms" = "600" ] || [ "$perms" = "400" ]; then
                record_pass "$creds_file permissions OK ($perms)"
            else
                record_warn "$creds_file permissions are $perms (recommended: 600)"
            fi
        else
            record_warn "$creds_file not found (relying on environment/instance credentials if any)"
        fi

        local aws_status aws_msg
        set +e
        aws_msg="$(run_as_target_user "$VENV_DIR/bin/python" - "$CFG_AWS_REGION" "$CFG_AWS_PROFILE" <<'PY' 2>&1
import sys
import boto3
from botocore.exceptions import ClientError, EndpointConnectionError, NoCredentialsError

region, profile = sys.argv[1], sys.argv[2] or None
session = boto3.Session(profile_name=profile, region_name=region or None)
creds = session.get_credentials()
if creds is None:
    print("NO_CREDS: No AWS credentials resolved")
    sys.exit(2)
try:
    ident = session.client("sts").get_caller_identity()
    print(f"OK: {ident.get('Arn')}")
    sys.exit(0)
except EndpointConnectionError as exc:
    print(f"WARN_NET: Credentials resolved locally, STS unreachable ({exc})")
    sys.exit(3)
except (NoCredentialsError, ClientError) as exc:
    print(f"FAIL_AUTH: {exc}")
    sys.exit(2)
PY
)"
        aws_status=$?
        set -e
        if [ "$aws_status" -eq 0 ]; then
            record_pass "AWS STS identity verified ($aws_msg)"
        elif [ "$aws_status" -eq 3 ]; then
            record_warn "AWS credentials resolved, network check skipped ($aws_msg)"
        else
            record_fail "AWS credentials check failed ($aws_msg)"
        fi
    fi

    # 7. systemd unit check
    local svc_active=0
    if [ -f "$SERVICE_PATH" ]; then
        local unit_user unit_exec
        unit_user="$(grep -E '^User=' "$SERVICE_PATH" | head -n1 | cut -d= -f2- || true)"
        unit_exec="$(grep -E '^ExecStart=' "$SERVICE_PATH" | head -n1 | cut -d= -f2- | awk '{print $1}' || true)"

        if [ -n "$unit_user" ] && id "$unit_user" >/dev/null 2>&1; then
            record_pass "systemd unit User='$unit_user' exists"
        else
            record_fail "systemd unit User='$unit_user' does not exist (would cause status=217/USER)"
        fi

        if [ -n "$unit_exec" ] && [ -x "$unit_exec" ]; then
            record_pass "systemd unit ExecStart binary exists: $unit_exec"
        else
            record_fail "systemd unit ExecStart binary missing/not executable: '$unit_exec'"
        fi

        if command -v systemctl >/dev/null 2>&1; then
            local enabled_state active_state
            enabled_state="$(systemctl is-enabled pilambdachart-agent 2>/dev/null || true)"
            active_state="$(systemctl is-active pilambdachart-agent 2>/dev/null || true)"
            if [ "$enabled_state" = "enabled" ]; then
                record_pass "systemd service pilambdachart-agent is enabled (state: ${active_state:-unknown})"
            else
                record_warn "systemd service pilambdachart-agent enabled='$enabled_state' active='$active_state'"
            fi
            if [ "$active_state" = "active" ]; then
                svc_active=1
            fi
        fi
    else
        record_warn "systemd service not installed at $SERVICE_PATH"
    fi

    # 8. Agent dry-run smoke test
    if [ "$svc_active" -eq 1 ]; then
        record_pass "Skipping dry-run smoke test because pilambdachart-agent is already active"
    elif command -v timeout >/dev/null 2>&1; then
        local dry_out dry_rc
        set +e
        dry_out="$(run_as_target_user timeout 6 "$VENV_DIR/bin/python" "$EDGE_DIR/src/agent.py" --config "$config_path" --dry-run 2>&1)"
        dry_rc=$?
        set -e
        if { [ "$dry_rc" -eq 0 ] || [ "$dry_rc" -eq 124 ]; } && ! printf "%s\n" "$dry_out" | grep -q "Traceback"; then
            record_pass "Agent dry-run smoke test started cleanly"
        else
            record_fail "Agent dry-run smoke test failed (exit=$dry_rc): $(printf "%s\n" "$dry_out" | tail -n 5)"
        fi
    else
        record_warn "'timeout' command unavailable; skipping dry-run smoke test"
    fi

    echo "----------------------------------------------------------"
    echo "Summary: Passed=$PASS_COUNT Warnings=$WARN_COUNT Failed=$FAIL_COUNT"
    if [ "$FAIL_COUNT" -gt 0 ]; then
        return 1
    fi
    return 0
}

main() {
    resolve_target_user

    if [ "$CHECK_ONLY" -eq 1 ]; then
        run_check
        exit $?
    fi

    if [ -z "$PROFILE_ARG" ] || [ -z "$DEVICE_ID" ]; then
        log_err "Both --profile and --device-id are required unless using --check."
        usage >&2
        exit 1
    fi

    if ! [[ "$DEVICE_ID" =~ ^[0-9]+$ ]] || [ "$DEVICE_ID" -le 0 ]; then
        log_err "--device-id must be a positive integer, got '$DEVICE_ID'."
        exit 1
    fi

    if ! PROFILE_PATH="$(resolve_profile_path "$PROFILE_ARG")"; then
        log_err "Profile file not found: '$PROFILE_ARG' (checked CWD and $EDGE_DIR)."
        exit 1
    fi

    log_info "Setting up PiLambdaChart Edge Client (User=$TARGET_USER, DeviceID=$DEVICE_ID, Region=$AWS_REGION)"
    install_apt_packages python3-venv python3-pip git
    ensure_virtualenv_base

    local inspect_args=(inspect --file "$PROFILE_PATH" --shell)
    if detect_pi5; then
        inspect_args+=(--pi5)
        log_info "Detected Raspberry Pi 5; selecting lgpio backend if GPIO sensors are configured."
    fi

    local profile_vars
    profile_vars="$("$VENV_DIR/bin/python" "$RENDER_HELPER" "${inspect_args[@]}")"
    eval "$profile_vars"

    # Install any additional OS/Python packages needed by the selected sensor profile
    # shellcheck disable=SC2086
    install_apt_packages $APT_PACKAGES
    install_profile_requirements

    configure_interfaces
    configure_groups
    setup_config_yaml
    setup_aws_credentials
    setup_systemd_service

    echo ""
    if [ "$REBOOT_REQUIRED" -eq 1 ]; then
        log_info "Setup complete, but a REBOOT is required for interface/group changes to take effect."
        log_info "After rebooting, verify everything with:"
        echo "  cd $EDGE_DIR && ./scripts/setup.sh --check"
        if [ "$NO_REBOOT" -eq 0 ] && [ -t 0 ]; then
            local reply
            read -r -p "Reboot now? [y/N]: " reply
            if [[ "$reply" =~ ^[Yy]$ ]]; then
                run_privileged reboot
            fi
        fi
    else
        run_check
    fi
}

main "$@"
