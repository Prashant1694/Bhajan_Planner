"""Bhajan Planner audio bridge launcher (runs without a console window).

  start | stop | restart | status       what the Start-menu entries run
  bhajan-bridge://start                 what the studio's "Start bridge" button opens
  install [--autostart] [--allow-origin https://your-site] | uninstall    one-time setup

See scripts/bp_bridge/launcher.py and scripts/setup-bridge-launcher.cmd.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from bp_bridge.launcher import main  # noqa: E402

if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
