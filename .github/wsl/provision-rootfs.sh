#!/bin/sh
# Provisions the ubuntu-base rootfs for the native WSL2 tests.
# CI caches the stopped distro's disk keyed on the provisioning files in .github/wsl.
set -eu

# Keep the cached rootfs small by skipping indexes and files the tests never read.
printf '%s\n' 'Acquire::Languages "none";' 'Acquire::IndexTargets::deb::DEP-11::DefaultEnabled "false";' \
  'Acquire::IndexTargets::deb::CNF::DefaultEnabled "false";' > /etc/apt/apt.conf.d/99claudian-ci
printf '%s\n' 'path-exclude=/usr/share/doc/*' 'path-exclude=/usr/share/man/*' 'path-exclude=/usr/share/locale/*' \
  'path-exclude=/usr/share/fish/completions/*' 'path-exclude=/usr/share/zsh/functions/Completion/*' > /etc/dpkg/dpkg.cfg.d/99claudian-ci
apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
  bash zsh csh tcsh fish python3 curl ca-certificates git libatomic1
apt-get clean
rm -rf /var/lib/apt/lists/*

# Pi and DeepSeek run on Linux Node. Keep this runtime independent of the Windows build.
# Keep compressed downloads off the cached disk, even after their files are removed.
downloads=$(mktemp -d /dev/shm/claudian.XXXXXX)
trap 'rm -rf "$downloads"' EXIT
archive=$downloads/node.tar.gz
curl --fail --silent --show-error --location --retry 3 https://nodejs.org/dist/v24.22.3/node-v24.22.3-linux-x64.tar.gz -o "$archive"
echo "061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2  $archive" | sha256sum -c -
mkdir -p /opt/claudian-wsl-node /usr/local/bin
tar -xzf "$archive" --strip-components=1 -C /opt/claudian-wsl-node node-v24.22.3-linux-x64/bin/node node-v24.22.3-linux-x64/lib/node_modules/npm
ln -sf /opt/claudian-wsl-node/bin/node /usr/local/bin/node
rm -f "$archive"

# Install outside PATH so the fixture suites still control CLI discovery.
mkdir -p /opt/claudian-clis
cp .github/wsl/package.json .github/wsl/package-lock.json /opt/claudian-clis/
cd /opt/claudian-clis
node /opt/claudian-wsl-node/lib/node_modules/npm/bin/npm-cli.js ci --cache "$downloads/npm" \
  --ignore-scripts --no-audit --no-fund
rm -rf "$downloads/npm" /opt/claudian-wsl-node/lib
ln -s node_modules/@anthropic-ai/claude-code-linux-x64/claude claude
for cli in codex pi dsh; do ln -s "node_modules/.bin/$cli" "$cli"; done

# xAI publishes the unified agent host separately from the legacy grok executable.
curl --fail --silent --show-error --location --retry 3 https://storage.googleapis.com/grok-build-public-artifacts/cli/unified/agent-host-2.0.31-linux-x86_64 -o grok
echo '096dcc26c625c745dc045761b5ca3025c2c95b954f049af1de4b4af6ec6287fc  grok' | sha256sum -c -

curl --fail --silent --show-error --location --retry 3 https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.5-6320729260687360/linux-x64/cli_linux_x64.tar.gz -o "$downloads/agy.tar.gz"
echo '3b9749fb83e1b10b22aa168449467d417b216a1dac595d574453f86c7f8022c46004381f9d5bf8898b44dd5bbc6cbacc9abc3c4b338dbcafb02f4962f36bb1f8  agy.tar.gz' | (cd "$downloads" && sha512sum -c -)
tar -xzf "$downloads/agy.tar.gz" antigravity
mv antigravity agy
rm -f "$downloads/agy.tar.gz"

curl --fail --silent --show-error --location --retry 3 https://opencode.ai/files/bin/2.7.0/opencode-linux-x64-baseline.tar.gz -o "$downloads/opencode.tar.gz"
echo 'da3079ad0a80fa2c4c751ac5a14e1d6f7877f2529cbc417a039fe563e7171c60  opencode.tar.gz' | (cd "$downloads" && sha256sum -c -)
tar -xzf "$downloads/opencode.tar.gz"
chmod +x agy claude grok opencode

# Flush the installed files before the runner shuts down WSL to cache the disk.
sync
