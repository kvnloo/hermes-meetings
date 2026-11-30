"""Run unit tests under the same package layout used by the plugin loader."""
import importlib.util
from pathlib import Path
import sys
import unittest

root = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('meeting_test_package', root / '__init__.py')
package = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = package
spec.loader.exec_module(package)
files = sorted(set(root.glob('*_test.py')) | {root / 'selftest.py', root / 'test_meetings.py'})
suite = unittest.TestLoader().loadTestsFromNames([f'{spec.name}.{p.stem}' for p in files])
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() and result.testsRun and not result.skipped else 1)
