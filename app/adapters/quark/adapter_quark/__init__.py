"""Quark Drive provider adapter for pan-scheduler.

``quarkpan`` is imported lazily inside
:meth:`adapter_quark.quark_client.QuarkService._client`, so importing this
package (and running its tests) works on machines without the library.
"""

from .manifest import MANIFEST

__all__ = ["MANIFEST"]
