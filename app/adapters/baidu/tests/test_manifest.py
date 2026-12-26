import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from adapter_baidu.manifest import CAPABILITIES, MANIFEST


class ManifestTest(unittest.TestCase):
    def test_provider_identity(self):
        self.assertEqual(MANIFEST["provider"], "baidu")
        self.assertEqual(MANIFEST["display_name"], "百度网盘")
        self.assertEqual(MANIFEST["auth_modes"], ["cookie"])
        self.assertEqual(MANIFEST["version"], "1")

    def test_required_capabilities(self):
        for capability in [
            "account.check", "account.quota", "share.probe", "share.transfer",
            "own.list", "own.meta", "own.mkdir", "own.rename", "own.copy",
            "own.share", "own.upload", "own.download",
        ]:
            self.assertIn(capability, MANIFEST["capabilities"])
        # /api/dirsize 与 /api/account/getprivilege 实测都答 errno 2（参数不对），
        # 宁可不声明，等逆出正确参数再上。
        self.assertNotIn("own.dirsize", MANIFEST["capabilities"])
        self.assertNotIn("account.privilege", MANIFEST["capabilities"])

    def test_delete_and_the_query_surface_are_declared(self):
        # own.remove exists and may answer SECURITY_VERIFICATION (Baidu's SMS
        # check), which the caller surfaces as a verify link. The recycle bin
        # stays undeclared: its restore/purge ride the same check with
        # unverified payloads.
        self.assertIn("own.remove", MANIFEST["capabilities"])
        # 2026-10-31 逆向桌面端后，回收站与版本端点都已实现并声明。
        self.assertIn("own.recycle", MANIFEST["capabilities"])
        for capability in ("own.search", "own.info", "own.revision"):
            self.assertIn(capability, MANIFEST["capabilities"])

    def test_capabilities_are_unique(self):
        capabilities = MANIFEST["capabilities"]
        self.assertEqual(len(capabilities), len(set(capabilities)))
        self.assertEqual(CAPABILITIES, frozenset(capabilities))


if __name__ == "__main__":
    unittest.main()
