import json
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from backend import engine
from backend.engine import WorkflowError


class ReportConcurrencyTests(unittest.TestCase):
    def test_concurrent_writers_respect_retention_without_failed_writes(self):
        with tempfile.TemporaryDirectory() as directory:
            report_dir = Path(directory)
            unrelated = report_dir / "notes.json"
            unrelated.write_text("preserve this file", encoding="utf-8")
            with patch.object(engine, "REPORT_DIR", report_dir), patch.object(engine, "MAX_REPORT_FILES", 3):
                with ThreadPoolExecutor(max_workers=8) as workers:
                    reports = list(workers.map(lambda index: engine.generate_report(
                        f"Report {index}", [{"result": index}]), range(80)))
                self.assertEqual(len(reports), 80)
                self.assertEqual(len({report["report_id"] for report in reports}), 80)
                retained = [path for path in report_dir.iterdir() if engine.REPORT_NAME.fullmatch(path.name)]
                self.assertEqual(len(retained), 3)
                for path in retained:
                    self.assertIn("sections", json.loads(engine.read_report(path.stem)))
            self.assertEqual(unrelated.read_text(encoding="utf-8"), "preserve this file")
            self.assertFalse(list(report_dir.glob(".report-*.tmp")))

    def test_report_reads_reject_invalid_missing_and_oversized_files(self):
        with tempfile.TemporaryDirectory() as directory:
            report_dir = Path(directory)
            report_id = "a" * 32
            with patch.object(engine, "REPORT_DIR", report_dir), patch.object(engine, "MAX_REPORT_BYTES", 32):
                for invalid in ("../secret", "A" * 32, "a" * 31, "a" * 33, None):
                    with self.subTest(invalid=invalid), self.assertRaises(WorkflowError):
                        engine.read_report(invalid)
                with self.assertRaisesRegex(WorkflowError, "not found"):
                    engine.read_report(report_id)
                path = report_dir / f"{report_id}.json"
                path.write_bytes(b"x" * 33)
                with self.assertRaisesRegex(WorkflowError, "size limit"):
                    engine.read_report(report_id)
                path.write_bytes(b'{"ok":true}')
                self.assertEqual(engine.read_report(report_id), b'{"ok":true}')

    def test_report_reads_reject_symlinks(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            report_dir = root / "reports"
            report_dir.mkdir()
            target = root / "private.json"
            target.write_text('{"private":true}', encoding="utf-8")
            report_id = "b" * 32
            (report_dir / f"{report_id}.json").symlink_to(target)
            with patch.object(engine, "REPORT_DIR", report_dir), self.assertRaisesRegex(WorkflowError, "not found"):
                engine.read_report(report_id)
