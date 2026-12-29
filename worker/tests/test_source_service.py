import importlib
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


class SourceServiceEntrypointTests(unittest.TestCase):
    def test_uvicorn_entrypoint_exports_app(self):
        module = importlib.import_module("source_service")
        self.assertIs(module.app, module.worker.app)

    def test_authorized_import_route_is_registered(self):
        module = importlib.import_module("source_service")
        routes = [
            route for route in module.app.routes
            if getattr(route, "path", None) == "/import"
            and "POST" in (getattr(route, "methods", set()) or set())
        ]
        self.assertEqual(len(routes), 1)


if __name__ == "__main__":
    unittest.main()
