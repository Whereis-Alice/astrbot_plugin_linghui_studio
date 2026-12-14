"""Grouped native config keeps routing, access and cross-server settings intact."""

import ast
import copy
import json
import os
from pathlib import Path
import tempfile
import types
import unittest
from unittest.mock import Mock

from configuration_layout import (
    FlatConfigView, flatten_grouped_config, flatten_schema, migrate_native_flat_config,
    snapshot_native_flat_config,
)
from config_persistence import should_restore_fallback_value
from test_generation_full_image import load_module

ROOT = Path(__file__).resolve().parents[1]
SCHEMA = json.loads((ROOT / '_conf_schema.json').read_text(encoding='utf-8'))


def native_defaults():
    return {
        name: {key: copy.deepcopy(item.get('default')) for key, item in group['items'].items()}
        for name, group in SCHEMA.items()
    }


class NativeConfig(dict):
    def __init__(self, path, values):
        super().__init__(copy.deepcopy(values))
        self.config_path = str(path)

    def save_config(self):
        Path(self.config_path).write_text(json.dumps(self, ensure_ascii=False), encoding='utf-8')


class GroupedConfigurationTest(unittest.TestCase):
    def test_real_native_file_snapshot_restores_every_field_then_reload_is_idempotent(self):
        old = {key: copy.deepcopy(item.get('default')) for key, item in flatten_schema(SCHEMA).items()}
        old.update({
            'drawing_channels': [{'id': 'miku', 'api_keys': 'test-only-secret', 'model': 'test-model'}],
            'active_drawing_channel': 'miku', 'reference_image_drawing_channel': '',
            'persona_channel_ids': ['miku'], 'show_model_info': True,
            'group_whitelist': ['official-platform:GroupMessage:openid'], 'global_total_limit': 42,
            'prompt_list': ['动图画:my prompt'], 'preset_config_version': 1,
            'preset_generation_options': [{'preset': '动图画', 'channel_ids': ['miku'], 'image_output_format': 'gif'}],
        })
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'plugin.json'
            path.write_text(json.dumps(old, ensure_ascii=False), encoding='utf-8-sig')
            snapshot = snapshot_native_flat_config(path, ROOT / '_conf_schema.json')
            self.assertEqual(snapshot, old)
            self.assertTrue(migrate_native_flat_config(path, ROOT / '_conf_schema.json'))
            # AstrBot loads the now-grouped values, adds missing defaults, then
            # the plugin wraps this native mapping for its existing flat code.
            saved = json.loads(path.read_text(encoding='utf-8-sig'))
            self.assertEqual(flatten_grouped_config(saved, SCHEMA), old)
            native = NativeConfig(path, saved)
            view = FlatConfigView(native, SCHEMA)
            self.assertEqual(set(saved), set(SCHEMA))
            self.assertEqual(flatten_grouped_config(saved, SCHEMA), old)
            self.assertEqual(dict(view), old)
            self.assertFalse(migrate_native_flat_config(path, ROOT / '_conf_schema.json'))

            # Later changes in AstrBot's own editor must survive a new reload.
            saved['channels']['active_drawing_channel'] = ''
            saved['persona']['persona_channel_ids'] = []
            saved['presets']['preset_generation_options'][0]['channel_ids'] = []
            next_view = FlatConfigView(NativeConfig(path, saved), SCHEMA)
            self.assertEqual(next_view['active_drawing_channel'], '')
            self.assertEqual(next_view['persona_channel_ids'], [])
            self.assertEqual(next_view['preset_generation_options'][0]['channel_ids'], [])
            next_view['show_model_info'] = False
            next_view.update(dashboard_theme='light', blocked_users=['x'])
            next_view.save_config()
            self.assertFalse(json.loads(path.read_text(encoding='utf-8'))['diagnostics']['show_model_info'])

    def test_partial_group_migration_keeps_group_values_and_moves_remaining_flat_values(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'plugin.json'
            path.write_text(json.dumps({
                'channels': {'active_drawing_channel': 'group-value'},
                'active_drawing_channel': 'stale-flat-value',
                'reference_image_drawing_channel': 'new-flat-value',
                'unrelated': 'preserved',
            }), encoding='utf-8')
            self.assertTrue(migrate_native_flat_config(path, ROOT / '_conf_schema.json'))
            migrated = json.loads(path.read_text(encoding='utf-8-sig'))
            self.assertEqual(migrated['channels']['active_drawing_channel'], 'group-value')
            self.assertEqual(migrated['channels']['reference_image_drawing_channel'], 'new-flat-value')
            self.assertEqual(migrated['unrelated'], 'preserved')
            self.assertNotIn('active_drawing_channel', migrated)
            self.assertNotIn('reference_image_drawing_channel', migrated)

    def test_view_update_iteration_pop_and_inplace_edits_use_native_storage(self):
        native = native_defaults()
        view = FlatConfigView(native, SCHEMA)
        view['drawing_channels'].append({'id': 'primary'})
        self.assertEqual(native['channels']['drawing_channels'], [{'id': 'primary'}])
        view.update(active_drawing_channel='primary', persona_channel_ids=['primary'])
        self.assertEqual(dict(view)['persona_channel_ids'], ['primary'])
        self.assertNotIn('channels', dict(view))
        view['preset_channel_bindings'] = [{'preset': 'old', 'channel_id': 'primary'}]
        self.assertIn('preset_channel_bindings', view)
        self.assertEqual(view.pop('preset_channel_bindings')[0]['preset'], 'old')
        self.assertNotIn('preset_channel_bindings', native)
        del view['active_drawing_channel']
        self.assertNotIn('active_drawing_channel', native['channels'])
        view['active_drawing_channel'] = ''
        self.assertEqual(native['channels']['active_drawing_channel'], '')

    def test_dashboard_import_handles_flat_and_grouped_sources_and_export_redacts_secrets(self):
        api_cls = load_module('dashboard_api').LinghuiDashboardApi
        native = native_defaults()
        view = FlatConfigView(native, SCHEMA)
        view.update(prompt_list=['test:prompt'], drawing_channels=[{
            'id': 'miku', 'api_keys': 'test-only-secret', 'model': 'test-model', 'enabled': True,
        }], preset_config_version=1, persona_channel_ids=['miku'])
        api = api_cls(types.SimpleNamespace(conf=view, data_mgr=types.SimpleNamespace(user_prompts={})))
        flat_document = api._export_config_document()
        self.assertNotIn('channels', flat_document['config'])
        self.assertNotIn('test-only-secret', json.dumps(flat_document))
        self.assertEqual(flat_document['config']['persona_channel_ids'], ['miku'])
        incoming = {'diagnostics': {'show_model_info': True},
                    'channels': {'active_drawing_channel': 'miku'},
                    'persona': {'persona_channel_ids': []}}
        flat = flatten_grouped_config(incoming, SCHEMA)
        normalized, ignored, _ = api._normalize_import_config(incoming)
        other, _, _ = api._normalize_import_config(flat)
        self.assertEqual(normalized, other)
        self.assertEqual(ignored, [])
        self.assertTrue(normalized['show_model_info'])
        self.assertEqual(normalized['persona_channel_ids'], [])

    def test_main_reads_nested_native_values_for_dynamic_fallback_comparison(self):
        tree = ast.parse((ROOT / 'main.py').read_text(encoding='utf-8'))
        cls = next(node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == 'LinghuiStudioPlugin')
        method = next(node for node in cls.body if isinstance(node, ast.FunctionDef) and node.name == '_read_native_config_values')
        namespace = {'Dict': dict, 'Any': object, 'json': json,
                     'flatten_grouped_config': flatten_grouped_config, '_PLUGIN_CONFIG_SCHEMA': SCHEMA}
        exec(compile(ast.fix_missing_locations(ast.Module(body=[method], type_ignores=[])), str(ROOT / 'main.py'), 'exec'), namespace)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'plugin.json'
            native = NativeConfig(path, native_defaults())
            view = FlatConfigView(native, SCHEMA)
            view['active_drawing_channel'] = 'new-choice'
            view.save_config()
            plugin = types.SimpleNamespace(conf=view)
            values = namespace['_read_native_config_values'](plugin, ['active_drawing_channel'])
            self.assertEqual(values, {'active_drawing_channel': 'new-choice'})
            result = should_restore_fallback_value(
                'active_drawing_channel', 'stale-choice', dynamic_keys={'active_drawing_channel'},
                legacy_restore_keys=set(), current_config=view, has_override_meta=True,
                schema_defaults={'active_drawing_channel': ''}, has_native_snapshot=True,
                native_value_at_fallback='old-choice',
            )
            self.assertEqual(result, (False, 'native-changed'))

    def test_group_schema_has_only_real_collapsible_sections_and_retains_all_leaves(self):
        leaves = flatten_schema(SCHEMA)
        self.assertEqual(len(leaves), 116)
        self.assertEqual(len(leaves), sum(len(group['items']) for group in SCHEMA.values()))
        for group in SCHEMA.values():
            self.assertEqual(group['type'], 'object')
            self.assertTrue(group['collapsed'])
            for definition in group['items'].values():
                self.assertNotIn('collapsed', definition)
                self.assertNotIn('【', definition['description'])


if __name__ == '__main__':
    unittest.main()
