"""Baidu Netdisk provider adapter for pan-scheduler.

Everything here talks to Baidu's own web/PCS endpoints with the account's
cookies: no third-party client library, no external binary. Importing the
package is therefore side-effect free.
"""

from .manifest import MANIFEST

__all__ = ["MANIFEST"]
