"""Basic-Auth domain controller for the core's WebDAV credentials."""
from __future__ import annotations

from wsgidav.dc.base_dc import BaseDomainController

from users import Users


class DavDomainController(BaseDomainController):
    def __init__(self, wsgidav_app, config):
        super().__init__(wsgidav_app, config)
        self.users = Users(config["dav_users_file"])

    def get_domain_realm(self, path_info, environ):
        return "/"

    def require_authentication(self, realm, environ):
        return True

    def supports_http_digest_auth(self):
        return False

    def basic_auth_user(self, realm, user_name, password, environ):
        record = self.users.verify(user_name, password)
        if record is None:
            return False
        # PATH_INFO is already decoded once by the server/WsgiDAV.
        path = str(environ.get("PATH_INFO") or "/").strip("/")
        first = path.split("/", 1)[0] if path else ""
        if first != user_name:
            return False
        environ["wsgidav.auth.user_name"] = user_name
        environ["wsgidav.auth.roles"] = ("reader",) if record.get("readOnly") else ("editor",)
        return True

    def is_share_anonymous(self, path_info):
        return False
