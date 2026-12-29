#!/usr/bin/env bash
set -euo pipefail

USER_NAME="omgtest"
USER_HOME="/home/${USER_NAME}"

mkdir -p "${USER_HOME}/.ssh"
if [ -f /omg-ssh-init/id_ed25519.pub ]; then
  cp /omg-ssh-init/id_ed25519.pub "${USER_HOME}/.ssh/authorized_keys"
  chmod 700 "${USER_HOME}/.ssh"
  chmod 600 "${USER_HOME}/.ssh/authorized_keys"
  chown -R "${USER_NAME}:${USER_NAME}" "${USER_HOME}/.ssh"
fi

# Stage isolated Linux omgd runtime under the standard remote path expected by omgd connect
if [ -f /omg-runtime/omgd ] && [ -f /omg-runtime/revision ]; then
  REV="$(tr -d "[:space:]" < /omg-runtime/revision)"
  VER_DIR="${USER_HOME}/.local/share/oh-my-ghostty/session-runtime/versions/${REV}"
  mkdir -p "${VER_DIR}" "${USER_HOME}/.omg/run"
  for f in omgd omg libghostty-vt.so.1 revision snapshot-revision verified checksums LICENSE.herdr LICENSE.termio THIRD-PARTY-NOTICES; do
    if [ -f "/omg-runtime/${f}" ]; then
      cp -f "/omg-runtime/${f}" "${VER_DIR}/${f}"
    fi
  done
  chmod 700 "${USER_HOME}/.local/share/oh-my-ghostty" "${USER_HOME}/.local/share/oh-my-ghostty/session-runtime" "${USER_HOME}/.local/share/oh-my-ghostty/session-runtime/versions" "${VER_DIR}" "${USER_HOME}/.omg" "${USER_HOME}/.omg/run"
  chmod 755 "${VER_DIR}/omgd" "${VER_DIR}/omg" "${VER_DIR}/libghostty-vt.so.1"
  chown -R "${USER_NAME}:${USER_NAME}" "${USER_HOME}/.local" "${USER_HOME}/.omg"
fi

# Seed sample remote Git repos for remote Git Inspector & same-path verification
if [ ! -d "${USER_HOME}/repos/demo-repo/.git" ]; then
  mkdir -p "${USER_HOME}/repos/demo-repo"
  chown -R "${USER_NAME}:${USER_NAME}" "${USER_HOME}/repos"
  su - "${USER_NAME}" -c "
    set -euo pipefail
    cd ~/repos/demo-repo
    git init -b main
    git config user.name \"OMG SSH Test\"
    git config user.email \"omg-ssh-test@local\"
    printf \"# Remote Demo Repo\n\nSeeded inside omg-ssh-target.\n\" > README.md
    printf \"hello from remote\n\" > note.txt
    git add README.md note.txt
    git commit -m \"Initial remote commit\"
    printf \"uncommitted remote change\n\" >> note.txt
  "
fi

if [ ! -d /tmp/omg-same-path-test/.git ]; then
  mkdir -p /tmp/omg-same-path-test
  chown -R "${USER_NAME}:${USER_NAME}" /tmp/omg-same-path-test
  su - "${USER_NAME}" -c "
    set -euo pipefail
    cd /tmp/omg-same-path-test
    git init -b remote-branch
    git config user.name \"OMG SSH Test\"
    git config user.email \"omg-ssh-test@local\"
    printf \"remote-host-marker=omg-ssh-target\n\" > host.txt
    git add host.txt
    git commit -m \"Seed remote same-path repo\"
  "
fi

exec /usr/sbin/sshd -D -e
