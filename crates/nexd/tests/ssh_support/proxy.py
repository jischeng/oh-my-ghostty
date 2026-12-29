"""Cloud-only SSH ProxyCommand. Interrupt just this connection on demand."""

import os
from pathlib import Path
import select
import socket
import sys


def forward(offline: Path) -> None:
    if offline.exists():
        return
    with socket.create_connection(("omg-ssh-target", 22), timeout=3) as target:
        while not offline.exists():
            for source in select.select([0, target], [], [], 0.025)[0]:
                if source == 0:
                    data = os.read(0, 65536)
                    if not data:
                        return
                    target.sendall(data)
                else:
                    data = target.recv(65536)
                    if not data:
                        return
                    while data:
                        data = data[os.write(1, data):]


if __name__ == "__main__":
    if len(sys.argv) != 2 or not Path(sys.argv[1]).is_absolute():
        raise SystemExit("usage: proxy.py /absolute/path/to/offline-marker")
    try:
        forward(Path(sys.argv[1]))
    except OSError:
        raise SystemExit(1)
