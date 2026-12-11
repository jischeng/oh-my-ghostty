"""Offline unit tests for dist/macos/build-lua-runtime.py."""

import importlib.util
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("build_lua_runtime", ROOT / "dist/macos/build-lua-runtime.py")
builder = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(builder)


class BuildLuaRuntimeTests(unittest.TestCase):
    def test_resolve_targets_handles_native_single_and_all(self):
        self.assertEqual(builder.resolve_targets("native", machine="arm64"), [("arm64", None)])
        self.assertEqual(builder.resolve_targets("native", machine="x86_64"), [("x86_64", None)])
        self.assertEqual(builder.resolve_targets("arm64", machine="arm64"), [("arm64", None)])
        self.assertEqual(
            builder.resolve_targets("x86_64", machine="arm64"),
            [("x86_64", "x86_64-apple-darwin")],
        )
        self.assertEqual(
            builder.resolve_targets("all", machine="arm64"),
            [("arm64", None), ("x86_64", "x86_64-apple-darwin")],
        )
        self.assertEqual(
            builder.resolve_targets("all", machine="x86_64"),
            [("x86_64", None), ("arm64", "aarch64-apple-darwin")],
        )

    def test_compute_source_revision_changes_with_inputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "lua-runtime/src").mkdir(parents=True)
            (root / "lua-runtime/Cargo.toml").write_text("[package]\nname = \"omg-lua\"\n")
            (root / "lua-runtime/src/main.rs").write_text("fn main() {}\n")
            rev1 = builder.compute_source_revision(root)
            self.assertEqual(len(rev1), 20)
            (root / "lua-runtime/src/main.rs").write_text("fn main() { println!(\"hi\"); }\n")
            rev2 = builder.compute_source_revision(root)
            self.assertNotEqual(rev1, rev2)

            compat = root / "lua-runtime/lua/omg/compat"
            compat.mkdir(parents=True)
            (compat / "rex.lua").write_text("return { v = 1 }\n")
            rev3 = builder.compute_source_revision(root)
            self.assertNotEqual(rev2, rev3)

            (compat / "rex.lua").write_text("return { v = 2 }\n")
            rev4 = builder.compute_source_revision(root)
            self.assertNotEqual(rev3, rev4)

    def test_stage_lua_resources_copies_when_present_and_skips_when_absent(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            dest = root / "out/Resources/lua"
            self.assertFalse(builder.stage_lua_resources(root, dest))
            self.assertFalse(dest.exists())

            src = root / "lua-runtime/lua/omg/compat"
            src.mkdir(parents=True)
            (src / "rex.lua").write_text("return {}\n")
            self.assertTrue(builder.stage_lua_resources(root, dest))
            self.assertEqual((dest / "omg/compat/rex.lua").read_text(), "return {}\n")

    def test_stage_lua_resources_stages_bundled_rex_compat_from_repo(self):
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "Contents/Resources/lua"
            self.assertTrue(builder.stage_lua_resources(ROOT, dest))
            staged = dest / "omg/compat/rex.lua"
            self.assertTrue(staged.is_file())
            content = staged.read_text()
            self.assertIn("rex._action_map", content)
            self.assertIn("com.superlogical.terminal.shell", content)


if __name__ == "__main__":
    unittest.main()
