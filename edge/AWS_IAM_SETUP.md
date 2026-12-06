# AWS IAM Credentials Setup for Edge Client

The Raspberry Pi edge client uploads telemetry data to AWS DynamoDB (`IoT_Telemetry` table) using a dedicated least-privilege IAM user (`pilambdachart-edge-client-user`) provisioned by Terraform in [`infrastructure/iam_client.tf`](../infrastructure/iam_client.tf). For infrastructure setup instructions and output descriptions, see [`infrastructure/README.md`](../infrastructure/README.md).

---

## 1. Retrieve Access Keys from Terraform Outputs

On your local machine (where Terraform is deployed), run the following commands in the `infrastructure/` directory to display the credentials:

```bash
cd infrastructure/

# 1. Print the Access Key ID
terraform output client_access_key_id

# 2. Print the Secret Access Key (unconcealed)
terraform output -raw client_secret_access_key
```

---

## 2. Configure Credentials on the Raspberry Pi

Log into your Raspberry Pi terminal **as the same Linux user that will run `pilambdachart-agent`** (for example, the `User=` configured in `/etc/systemd/system/pilambdachart-agent.service`) and create `~/.aws/credentials`:

```bash
mkdir -p ~/.aws
nano ~/.aws/credentials
```

Paste the credentials retrieved from Terraform (using `[default]` or a named profile):

```ini
# Default profile (single app on Pi)
[default]
aws_access_key_id     = AKIA... (your client_access_key_id from terraform output)
aws_secret_access_key = ...     (your client_secret_access_key from terraform output)

# Named profile (if multiple AWS apps run on the same Pi)
[pilambdachart]
aws_access_key_id     = AKIA...
aws_secret_access_key = ...
```

Configure your target AWS region in `~/.aws/config`:

```bash
nano ~/.aws/config
```

```ini
[default]
region = us-east-1

[profile pilambdachart]
region = us-east-1
```

*(Replace `us-east-1` with the `aws_region` configured in your `infrastructure/terraform.tfvars`.)*

Set secure file permissions on the credential files:

```bash
chmod 600 ~/.aws/credentials ~/.aws/config
```

---

## 3. Using Named AWS Profiles (Optional)

If your Raspberry Pi already runs another AWS application using `[default]`, configure PiLambdaChart to use the `[pilambdachart]` profile:

1. **Via `config.yaml`**:
   ```yaml
   aws:
     profile: "pilambdachart"
     region: "us-east-1"
   ```
2. **Via Environment Variable** (or `Environment=AWS_PROFILE=pilambdachart` in `pilambdachart-agent.service`):
   ```bash
   AWS_PROFILE=pilambdachart python src/agent.py
   ```

> **Note:** With `~/.aws/credentials` configured under the agent's Linux user, both standard execution (`python src/agent.py`) and background `systemd` execution will automatically resolve your AWS credentials.
