"""plugin.yaml must parse as strict YAML: Hermes refuses to install otherwise."""
from pathlib import Path
import unittest

import yaml

MANIFEST = Path(__file__).with_name('plugin.yaml')


class ManifestTest(unittest.TestCase):
    def test_manifest_is_valid_yaml(self):
        data = yaml.safe_load(MANIFEST.read_text())
        self.assertIsInstance(data, dict)
        self.assertEqual(data['name'], 'hermes-meetings')

    def test_config_schema_descriptions_are_strings(self):
        data = yaml.safe_load(MANIFEST.read_text())
        entries = list(data['config_schema'].items()) + [(e['name'], e) for e in data['requires_env']]
        for key, spec in entries:
            with self.subTest(key=key):
                self.assertIsInstance(spec, dict)
                self.assertIsInstance(spec.get('description'), str)
                self.assertTrue(spec['description'].strip())
