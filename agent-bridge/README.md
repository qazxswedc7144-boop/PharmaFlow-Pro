# PharmaFlow Agent Bridge (Termux)

This directory contains a **read-only local repository search helper** for the first RBAC-PR-1 recovery task.

## Safety boundaries

- Searches the local working tree only.
- Does not edit project files, run tests, execute shell commands from GitHub, access databases, or deploy.
- Does not upload search results anywhere.
- Keeps the report under the user's Termux home cache, outside the repository.
- Never put tokens, credentials, .env files, or search reports in this public repository.

## First task: RBAC-PR-1 missing specification

The helper searches for:
- Ensure t (case-insensitive)
- RBAC-PR-1

It excludes dependency/build/cache directories and common environment/secret files. Results are local and must be reviewed before sharing.

## Termux setup

If the PharmaFlow-Pro repository is already cloned on the phone:

    cd ~/PharmaFlow-Pro
    git fetch origin feature/agent-bridge
    git switch feature/agent-bridge
    bash agent-bridge/termux-search-rbac.sh

If it is not cloned yet:

    pkg update
    pkg install git grep
    git clone --branch feature/agent-bridge https://github.com/qazxswedc7144-boop/PharmaFlow-Pro.git
    cd PharmaFlow-Pro
    bash agent-bridge/termux-search-rbac.sh

The report is written to:

    $HOME/.cache/pharmaflow-agent-bridge/RBAC-PR-1-search.txt

Review it locally. Do not paste credentials or unrelated private data into ChatGPT.

## Current bridge status

This is phase 1: local read-only execution. A secure private return channel is not configured yet. Because the source repository is public, task payloads and reports must not be committed to it. No GitHub token is needed for this search helper.
