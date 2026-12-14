import base64
import importlib
import io
import json
import pathlib
import sys
import tempfile
import types
import unittest
from datetime import datetime, timedelta

from PIL import Image

from configuration_layout import flatten_schema


ROOT = pathlib.Path(__file__).resolve().parents[1]
PACKAGE = "linghui_test_package"


def _ensure_test_package():
    if PACKAGE not in sys.modules:
        package = types.ModuleType(PACKAGE)
        package.__path__ = [str(ROOT)]
        sys.modules[PACKAGE] = package

    if "astrbot" not in sys.modules:
        astrbot = types.ModuleType("astrbot")
        astrbot.logger = types.SimpleNamespace(
            info=lambda *args, **kwargs: None,
            warning=lambda *args, **kwargs: None,
            error=lambda *args, **kwargs: None,
            exception=lambda *args, **kwargs: None,
            debug=lambda *args, **kwargs: None,
        )
        sys.modules["astrbot"] = astrbot


def _load_module(name, *, with_quart=False):
    _ensure_test_package()
    if with_quart and "quart" not in sys.modules:
        try:
            importlib.import_module("quart")
        except ImportError:
            sys.modules["quart"] = types.ModuleType("quart")
    if with_quart:
        # Patch this module's bindings instead of replacing Quart globally;
        # the real OneBot SDK also imports Quart in mixed regression suites.
        quart = sys.modules["quart"]
        if not hasattr(quart, "jsonify"):
            quart.jsonify = lambda payload: payload
            quart.request = types.SimpleNamespace(args={})

            async def placeholder_send_file(*args, **kwargs):
                return args, kwargs

            quart.send_file = placeholder_send_file
    module = importlib.import_module(f"{PACKAGE}.{name}")
    if with_quart:
        module.jsonify = lambda payload: payload
        module.request = types.SimpleNamespace(args={})

        async def send_file(*args, **kwargs):
            return args, kwargs

        module.send_file = send_file
    return module


class AccessPolicyTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.AccessPolicy = _load_module("access_control").AccessPolicy

    def test_group_whitelist_grants_access_without_granting_unlimited_quota(self):
        policy = self.AccessPolicy({"group_whitelist": ["10001"]})
        decision = policy.evaluate("20001", "10001")
        self.assertTrue(decision.allowed)
        self.assertFalse(decision.unlimited)
        self.assertEqual(decision.level, "limited")

    def test_blacklist_has_priority_over_unlimited_lists(self):
        policy = self.AccessPolicy({
            "group_whitelist": ["10001"],
            "unlimited_users": ["20001"],
            "unlimited_groups": ["10001"],
            "blocked_users": ["20001"],
        })
        decision = policy.evaluate("20001", "10001")
        self.assertFalse(decision.allowed)
        self.assertEqual(decision.level, "blocked_user")

    def test_admin_still_needs_an_allowed_group(self):
        policy = self.AccessPolicy({"group_whitelist": ["10001"], "admins_unlimited": True})
        denied = policy.evaluate("admin", "10002", is_admin=True)
        allowed = policy.evaluate("admin", "10001", is_admin=True)
        self.assertFalse(denied.allowed)
        self.assertTrue(allowed.allowed)
        self.assertTrue(allowed.unlimited)

    def test_private_messages_require_the_explicit_switch(self):
        disabled = self.AccessPolicy({"allow_private_messages": False}).evaluate("20001", "")
        enabled = self.AccessPolicy({"allow_private_messages": True}).evaluate("20001", "")
        self.assertFalse(disabled.allowed)
        self.assertTrue(enabled.allowed)


class ConfigurationDocumentationTest(unittest.TestCase):
    def test_schema_fields_have_user_facing_hints(self):
        grouped_schema = json.loads((ROOT / "_conf_schema.json").read_text(encoding="utf-8"))

        for name, definition in grouped_schema.items():
            self.assertEqual(definition.get("type"), "object", f"{name} is not a configuration group")
            self.assertIsInstance(definition.get("collapsed"), bool, f"{name} is missing its fold state")
            self.assertTrue(definition.get("description"), f"{name} is missing a group description")
            self.assertTrue(definition.get("hint"), f"{name} is missing a group hint")
            self.assertTrue(definition.get("items"), f"{name} has no configuration fields")

        schema = flatten_schema(grouped_schema)

        for name, definition in schema.items():
            self.assertTrue(definition.get("hint"), f"{name} is missing a configuration hint")
            self.assertTrue(definition.get("description"), f"{name} is missing a configuration description")
            for template in (definition.get("templates") or {}).values():
                for field_name, field in (template.get("items") or {}).items():
                    self.assertTrue(field.get("hint"), f"{name}.{field_name} is missing a configuration hint")

    def test_current_runtime_settings_remain_configurable_and_retired_settings_are_gone(self):
        schema = flatten_schema(json.loads((ROOT / "_conf_schema.json").read_text(encoding="utf-8")))
        expected = {
            "interface_mode", "base_url", "api_keys", "model_list", "model",
            "text_to_image_model", "text_to_image_api_url", "text_to_image_api_keys",
            "image_resolution", "image_aspect_ratio", "enable_luxury_mode",
            "luxury_request_count", "show_model_info", "debug_mode", "prefix",
            "extra_prefix", "use_proxy", "proxy_url", "timeout",
            "result_image_download_timeout", "result_image_download_retries", "use_stream",
            "download_retries", "help_text", "generating_msg_template", "user_whitelist",
            "user_blacklist", "enable_obedient_mode", "obedient_whitelist",
            "group_whitelist", "group_blacklist", "enable_user_limit",
            "enable_group_limit", "enable_checkin", "checkin_fixed_reward",
            "enable_random_checkin", "checkin_random_reward_max", "preset_table_quality",
            "preset_table_columns", "enable_llm_tool", "llm_show_progress",
            "llm_cooldown_seconds", "enable_llm_auto_detect", "context_rounds",
            "auto_detect_confidence", "context_max_messages", "context_max_sessions",
            "batch_max_images", "batch_concurrency", "batch_retries",
            "enable_preset_ref_images", "enable_persona_mode", "persona_name",
            "persona_description", "persona_trigger_keywords", "persona_scene_prompts",
            "persona_default_prompt", "persona_photo_style", "enable_rebellious_mode",
            "rebellious_probability", "prompt_list",
        }
        retired = set(_load_module("configuration_cleanup").REMOVED_CONFIG_KEYS)
        self.assertTrue((expected - retired | {"drawing_channels", "persona_channel_ids"}).issubset(schema))
        self.assertTrue(retired.isdisjoint(schema))
        channel_fields = schema["drawing_channels"]["templates"]["drawing_channel"]["items"]
        self.assertTrue({"base_url", "api_keys", "model", "image_resolution", "image_aspect_ratio"}.issubset(channel_fields))

    def test_default_presets_keep_upstream_pack_and_linghui_additions(self):
        schema = flatten_schema(json.loads((ROOT / "_conf_schema.json").read_text(encoding="utf-8")))
        entries = schema["prompt_list"]["default"]
        names = [entry.split(":", 1)[0] for entry in entries]
        upstream_names = {
            "手办化", "手办化2", "手办化3", "手办化4", "手办化5", "手办化6",
            "Q版化", "cos化", "cos自拍", "痛屋化", "痛屋化2", "痛车化",
            "孤独的我", "第一视角", "第三视角", "鬼图", "贴纸化", "玉足",
            "玩偶化", "cos相遇", "三视图", "穿搭拆解", "拆解图", "角色界面",
            "角色设定", "3D打印", "微型化", "挂件化", "姿势表", "高清修复",
            "人物转身", "绘画四宫格", "发型九宫格", "头像九宫格", "表情九宫格",
            "多机位", "电影分镜", "动漫分镜", "真人化", "真人化2", "半真人",
            "半融合", "洗澡", "洗澡2",
        }
        enhanced_names = {
            "捧脸", "变真人", "果冻化", "变COS", "漫画封面", "证件照", "男友视角", "漏腰", "GIF表情",
        }
        self.assertEqual(len(names), len(set(names)))
        self.assertEqual(set(names), upstream_names | enhanced_names)
        self.assertEqual(len(names), 53)

    def test_upstream_public_command_aliases_remain_registered(self):
        source = (ROOT / "main.py").read_text(encoding="utf-8")
        aliases = {
            "lm列表", "lmlist", "lm添加", "lma", "lm删除", "lmd", "lm查看", "lmv",
            "lm删", "删除预设", "lm预览",
            "手办化签到", "手办化查询次数", "切换模型", "手办化今日统计",
            "手办化增加用户次数", "手办化增加群组次数",
            "手办化帮助", "lmh", "lmref添加", "lmref查看", "lmref清除",
            "lmref删除", "lmref统计", "lmref列表", "添加参考图", "查看参考图",
            "清除参考图", "删除参考图", "参考图统计", "参考图列表", "图片转PDF",
            "合成PDF", "添加人设图", "查看人设图", "清除人设图", "场景列表",
        }
        for alias in aliases:
            self.assertIn(f'"{alias}"', source, f"missing upstream command alias: {alias}")


class PromptProcessorTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.PromptProcessor = _load_module("prompt_processor").PromptProcessor

    def test_openai_compatible_endpoints_are_normalized(self):
        endpoint = self.PromptProcessor._endpoint
        self.assertEqual(endpoint("https://api.example.com"), "https://api.example.com/v1/chat/completions")
        self.assertEqual(endpoint("https://api.example.com/v1/"), "https://api.example.com/v1/chat/completions")
        self.assertEqual(
            endpoint("https://api.example.com/v1/chat/completions"),
            "https://api.example.com/v1/chat/completions",
        )


class QqDeliveryTimeoutTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.is_ambiguous_timeout = _load_module("utils").is_ambiguous_message_delivery_timeout

    def test_qq_send_receipt_timeout_is_the_only_delivery_timeout_treated_as_ambiguous(self):
        self.assertTrue(type(self).is_ambiguous_timeout(
            "ActionFailed: Timeout: NodeIKernelMsgService/sendMsg ListenerName:onMsgInfoListUpdate"
        ))
        self.assertTrue(type(self).is_ambiguous_timeout(
            "timeout while waiting for sendMsg response"
        ))
        self.assertFalse(type(self).is_ambiguous_timeout("Timeout while contacting the drawing provider"))
        self.assertFalse(type(self).is_ambiguous_timeout("NodeIKernelMsgService/sendMsg rejected the request"))


class DrawingChannelRouterTest(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.module = _load_module("channel_router")
        cls.original_api_manager = cls.module.ApiManager

    def setUp(self):
        class FakeApiManager:
            calls = []
            prompts = []
            outcomes = {}

            def __init__(self, config):
                self.config = dict(config)
                self._session = None

            @staticmethod
            def _normalize_keys(value):
                if isinstance(value, str):
                    return [item.strip() for item in value.replace(",", "\n").splitlines() if item.strip()]
                if isinstance(value, (list, tuple, set)):
                    return [str(item).strip() for item in value if str(item).strip()]
                return []

            async def call_api(self, *args, **kwargs):
                name = self.config.get("base_url")
                FakeApiManager.calls.append(name)
                FakeApiManager.prompts.append(args[1])
                return FakeApiManager.outcomes[name]

            def get_last_metrics(self):
                return {"transport": self.config.get("base_url")}

        self.fake_api_manager = FakeApiManager
        self.module.ApiManager = FakeApiManager

    def tearDown(self):
        self.module.ApiManager = self.original_api_manager

    def _router(self, config):
        return self.module.DrawingChannelRouter(config)

    async def test_auto_mode_skips_channels_not_enabled_for_fallback(self):
        self.fake_api_manager.outcomes = {
            "primary": "primary failed",
            "disabled-backup": b"should not be used",
            "backup": b"fallback result",
        }
        router = self._router({
            "drawing_channels": [
                {"id": "primary", "base_url": "primary", "api_keys": "one"},
                {"id": "disabled", "base_url": "disabled-backup", "api_keys": "two", "fallback_enabled": False},
                {"id": "backup", "base_url": "backup", "api_keys": "three", "fallback_enabled": True},
            ]
        })
        result = await router.call_api([], "prompt", "model")
        self.assertEqual(result, b"fallback result")
        self.assertEqual(self.fake_api_manager.calls, ["primary", "backup"])
        self.assertEqual(router.get_last_metrics()["channel_id"], "backup")
        await router.close()

    async def test_selected_channel_is_primary_and_model_overrides_are_resolved(self):
        router = self._router({
            "model": "global-model",
            "text_to_image_model": "global-text-model",
            "active_drawing_channel": "backup",
            "drawing_channels": [
                {"id": "primary", "base_url": "primary", "api_keys": "one", "fallback_enabled": False},
                {
                    "id": "backup",
                    "base_url": "backup",
                    "api_keys": "two",
                    "model": "backup-model",
                    "text_to_image_model": "backup-text-model",
                },
            ],
        })
        self.assertEqual([item["id"] for item in router._ordered_channels()], ["backup"])
        channel = router.channels()[1]
        self.assertEqual(router._resolve_model("", channel, True), "backup-text-model")
        self.assertEqual(router._resolve_model("custom-model", channel, True), "custom-model")
        await router.close()

    async def test_reference_image_route_can_use_its_own_channel_and_model(self):
        self.fake_api_manager.outcomes = {"image-route": b"reference result"}
        router = self._router({
            "model": "global-model",
            "active_drawing_channel": "text-only",
            "reference_image_drawing_channel": "image-route",
            "drawing_channels": [
                {
                    "id": "text-only",
                    "base_url": "text-only",
                    "api_keys": "one",
                    "reference_image_enabled": False,
                },
                {
                    "id": "image-route",
                    "base_url": "image-route",
                    "api_keys": "two",
                    "image_edit_model": "reference-model",
                },
            ],
        })
        self.assertEqual([item["id"] for item in router._ordered_channels(True)], ["image-route"])
        result = await router.call_api([b"reference"], "portrait", "")
        self.assertEqual(result, b"reference result")
        self.assertEqual(self.fake_api_manager.calls, ["image-route"])
        self.assertEqual(router.get_last_metrics()["model"], "reference-model")
        await router.close()

    def test_channel_specific_image_edit_transport_overrides_the_shared_default(self):
        router = self._router({
            "image_edit_transport": "json",
            "drawing_channels": [{
                "id": "primary",
                "base_url": "primary",
                "api_keys": "one",
                "image_edit_transport": "multipart",
            }],
        })
        channel_config = router._channel_config(router.channels()[0])
        self.assertEqual(channel_config["image_edit_transport"], "multipart")

    def test_channels_without_own_key_cannot_use_removed_global_key_pool(self):
        router = self._router({
            "api_keys": "shared-key",
            "drawing_channels": [{"id": "primary", "base_url": "primary"}],
        })
        self.assertFalse(router.has_available_keys())

    async def test_custom_negative_prompt_is_added_after_prompt_preparation(self):
        self.fake_api_manager.outcomes = {"primary": "primary failed", "backup": b"result"}
        router = self._router({
            "drawing_channels": [
                {"id": "primary", "base_url": "primary", "api_keys": "one"},
                {"id": "backup", "base_url": "backup", "api_keys": "two"},
            ],
        })

        class PreparedPrompt:
            async def prepare(self, prompt):
                return f"prepared: {prompt}"

        router.prompt_processor = PreparedPrompt()
        result = await router.call_api(
            [], "cinematic portrait", "model", negative_prompt="blurry, watermark"
        )
        self.assertEqual(result, b"result")
        self.assertEqual(
            self.fake_api_manager.prompts,
            [
                "prepared: cinematic portrait\n\nNegative prompt: blurry, watermark",
                "prepared: cinematic portrait\n\nNegative prompt: blurry, watermark",
            ],
        )
        await router.close()

    async def test_final_instruction_is_last_and_shared_by_every_fallback(self):
        self.fake_api_manager.outcomes = {"primary": "primary failed", "backup": b"result"}
        router = self._router({
            "drawing_channels": [
                {"id": "primary", "base_url": "primary", "api_keys": "one"},
                {"id": "backup", "base_url": "backup", "api_keys": "two"},
            ],
        })

        class PreparedPrompt:
            async def prepare(self, prompt):
                return f"prepared: {prompt}"

        router.prompt_processor = PreparedPrompt()
        instruction = "图片不带艾特名字和 ID"
        result = await router.call_api(
            [],
            "cinematic portrait",
            "model",
            negative_prompt="blurry",
            final_instruction=instruction,
        )
        self.assertEqual(result, b"result")
        expected = (
            "prepared: cinematic portrait\n\nNegative prompt: blurry\n\n"
            "图片不带艾特名字和 ID"
        )
        self.assertEqual(self.fake_api_manager.prompts, [expected, expected])
        self.assertTrue(all(prompt.endswith(instruction) for prompt in self.fake_api_manager.prompts))
        await router.close()


class DashboardRegistrationTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.DashboardApi = _load_module("dashboard_api", with_quart=True).LinghuiDashboardApi

    def test_registers_the_routes_used_by_the_plugin_page(self):
        registered = []

        class Context:
            def register_web_api(self, path, handler, methods, description):
                registered.append((path, methods, description))

        plugin = types.SimpleNamespace(context=Context(), conf={}, data_mgr=types.SimpleNamespace(user_prompts={}))
        self.DashboardApi(plugin).register()
        self.assertEqual(
            [path for path, _, _ in registered],
            [
                "/astrbot_plugin_linghui_studio/channels_export",
                "/astrbot_plugin_linghui_studio/channels_import",
                "/astrbot_plugin_linghui_studio/get_config",
                "/astrbot_plugin_linghui_studio/dashboard_theme",
                "/astrbot_plugin_linghui_studio/dashboard_density",
                "/astrbot_plugin_linghui_studio/save_config",
                "/astrbot_plugin_linghui_studio/preset_create",
                "/astrbot_plugin_linghui_studio/get_usage",
                "/astrbot_plugin_linghui_studio/adjust_credit",
                "/astrbot_plugin_linghui_studio/reset_credit",
                "/astrbot_plugin_linghui_studio/reference",
                "/astrbot_plugin_linghui_studio/asset",
                "/astrbot_plugin_linghui_studio/reference_full_image",
                "/astrbot_plugin_linghui_studio/reference_download",
                "/astrbot_plugin_linghui_studio/generation_history",
                "/astrbot_plugin_linghui_studio/generation_preview",
                "/astrbot_plugin_linghui_studio/generation_full_image",
                "/astrbot_plugin_linghui_studio/generation_prompt",
                "/astrbot_plugin_linghui_studio/generation_download",
                "/astrbot_plugin_linghui_studio/generation_sources",
                "/astrbot_plugin_linghui_studio/generation_source_preview",
                "/astrbot_plugin_linghui_studio/generation_source_download",
                "/astrbot_plugin_linghui_studio/generation_record",
                "/astrbot_plugin_linghui_studio/route_health",
                "/astrbot_plugin_linghui_studio/generation_tasks",
                "/astrbot_plugin_linghui_studio/generation_task",
                "/astrbot_plugin_linghui_studio/persona_state",
                "/astrbot_plugin_linghui_studio/session_overrides",
                "/astrbot_plugin_linghui_studio/studio",
                "/astrbot_plugin_linghui_studio/studio_asset",
                "/astrbot_plugin_linghui_studio/studio_generate",
                "/astrbot_plugin_linghui_studio/channel_models",
                "/astrbot_plugin_linghui_studio/config_export",
                "/astrbot_plugin_linghui_studio/config_import",
            ],
        )

    def test_dashboard_preset_rows_include_chat_side_presets(self):
        plugin = types.SimpleNamespace(
            context=types.SimpleNamespace(),
            conf={"prompt_list": ["config:from config"]},
            data_mgr=types.SimpleNamespace(user_prompts={"chat": "from chat", "config": "chat override"}),
        )
        rows = self.DashboardApi(plugin)._preset_rows()
        defaults = {"channel_id": "", "channel_ids": [], "image_output_format": "auto",
                    "image_frame_count": 9, "image_frame_duration_ms": 200, "image_complexity": "auto",
                    "image_aspect_ratio": ""}
        self.assertEqual(rows, [
            {"name": "chat", "original_name": "chat", "prompt": "from chat", "source": "custom", **defaults},
            {"name": "config", "original_name": "config", "prompt": "chat override", "source": "custom", **defaults},
        ])

    def test_dashboard_preserves_or_clears_a_masked_channel_key_explicitly(self):
        plugin = types.SimpleNamespace(
            context=types.SimpleNamespace(),
            conf={
                "drawing_channels": [
                    {"id": "primary", "api_keys": "existing-key", "base_url": "https://old.example"}
                ]
            },
            data_mgr=types.SimpleNamespace(user_prompts={}),
        )
        api = self.DashboardApi(plugin)
        renamed = api._normalize_channels([
            {
                "id": "renamed",
                "original_id": "primary",
                "base_url": "https://new.example",
                "image_edit_transport": "multipart",
                "reference_image_enabled": False,
                "image_edit_model": "reference-model",
                "api_keys": "",
            }
        ])
        cleared = api._normalize_channels([
            {
                "id": "primary",
                "api_keys": "",
                "clear_api_keys": True,
            }
        ])
        self.assertEqual(renamed[0]["api_keys"], "existing-key")
        self.assertEqual(renamed[0]["image_edit_transport"], "multipart")
        self.assertFalse(renamed[0]["reference_image_enabled"])
        self.assertEqual(renamed[0]["image_edit_model"], "reference-model")
        self.assertEqual(cleared[0]["api_keys"], "")
        self.assertEqual(renamed[0]["__template_key"], "drawing_channel")
        self.assertEqual(cleared[0]["__template_key"], "drawing_channel")


class DashboardSaveTest(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.DashboardApi = _load_module("dashboard_api", with_quart=True).LinghuiDashboardApi

    async def test_custom_negative_prompt_is_saved_from_dashboard(self):
        class DataManager:
            user_prompts = {}

            def reload_prompts(self):
                pass

        async def refresh():
            pass

        saved_keys = []
        plugin = types.SimpleNamespace(
            conf={},
            data_mgr=DataManager(),
            _load_persona_scenes=lambda: None,
            _save_config=lambda changed_keys=None: saved_keys.append(changed_keys),
            api_mgr=types.SimpleNamespace(refresh=refresh),
        )
        api = self.DashboardApi(plugin)

        async def request_body():
            return {
                "settings": {"generation_cache_retention_days": 14},
                "prompt_tools": {"custom_drawing_negative_prompt": "blurry, watermark"},
            }

        api._json_body = request_body
        response = await api.save_config()
        self.assertTrue(response["success"])
        self.assertEqual(plugin.conf["custom_drawing_negative_prompt"], "blurry, watermark")
        self.assertEqual(plugin.conf["generation_cache_retention_days"], 14)
        self.assertEqual(
            saved_keys,
            [["custom_drawing_negative_prompt", "generation_cache_retention_days"]],
        )

    async def test_channel_selectors_are_saved_as_explicit_changed_fields(self):
        class DataManager:
            user_prompts = {}

            def reload_prompts(self):
                pass

        async def refresh():
            pass

        saved_keys = []
        plugin = types.SimpleNamespace(
            conf={},
            data_mgr=DataManager(),
            _load_persona_scenes=lambda: None,
            _save_config=lambda changed_keys=None: saved_keys.append(changed_keys),
            api_mgr=types.SimpleNamespace(refresh=refresh),
        )
        api = self.DashboardApi(plugin)

        async def request_body():
            return {
                "channels": [
                    {"id": "primary", "base_url": "https://primary.example"},
                    {"id": "reference", "base_url": "https://reference.example"},
                ],
                "active_drawing_channel": "primary",
                "reference_image_drawing_channel": "reference",
            }

        api._json_body = request_body
        response = await api.save_config()

        self.assertTrue(response["success"])
        self.assertEqual(plugin.conf["active_drawing_channel"], "primary")
        self.assertEqual(plugin.conf["reference_image_drawing_channel"], "reference")
        self.assertEqual(
            saved_keys,
            [[
                "active_drawing_channel",
                "drawing_channels",
                "preset_channel_bindings",
                "preset_config_version",
                "preset_generation_options",
                "reference_image_drawing_channel",
            ]],
        )


class DashboardThemeSaveTest(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.DashboardApi = _load_module("dashboard_api", with_quart=True).LinghuiDashboardApi

    async def test_theme_is_saved_without_submitting_the_rest_of_the_dashboard_form(self):
        saved_keys = []
        plugin = types.SimpleNamespace(
            conf={"model": "leave-this-alone"},
            _save_config=lambda changed_keys: saved_keys.append(changed_keys),
        )
        api = self.DashboardApi(plugin)

        async def request_body():
            return {"theme": "terminal"}

        api._json_body = request_body
        response = await api.save_dashboard_theme()

        self.assertTrue(response["success"])
        self.assertEqual(plugin.conf["dashboard_theme"], "terminal")
        self.assertEqual(plugin.conf["model"], "leave-this-alone")
        self.assertEqual(saved_keys, [["dashboard_theme"]])

    async def test_invalid_theme_is_rejected(self):
        plugin = types.SimpleNamespace(conf={}, _save_config=lambda changed_keys: None)
        api = self.DashboardApi(plugin)

        async def request_body():
            return {"theme": "not-a-theme"}

        api._json_body = request_body
        response, status = await api.save_dashboard_theme()

        self.assertFalse(response["success"])
        self.assertEqual(status, 400)


class DashboardUsageTest(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.DashboardApi = _load_module("dashboard_api", with_quart=True).LinghuiDashboardApi

    async def test_daily_usage_exposes_group_and_user_counts(self):
        today = datetime.now().strftime("%Y-%m-%d")
        manager = types.SimpleNamespace(
            user_counts={"user-1": 8},
            group_counts={"group-1": 12},
            user_checkin_data={},
            daily_stats={"date": today, "users": {"user-1": 3}, "groups": {"group-1": 2}},
            identity_labels={
                "users": {"user-1": {"name": "Alice"}},
                "groups": {"group-1": {"name": "Example Group"}},
            },
            get_preset_ref_stats=lambda: {},
        )
        payload = await self.DashboardApi(types.SimpleNamespace(data_mgr=manager)).get_usage()
        self.assertEqual(payload["daily_stats"]["users"], {"user-1": 3})
        self.assertEqual(payload["daily_stats"]["groups"], {"group-1": 2})
        self.assertEqual(payload["users"][0]["name"], "Alice")
        self.assertEqual(payload["groups"][0]["name"], "Example Group")
        self.assertEqual(payload["identity_labels"]["users"]["user-1"], "Alice")

    async def test_stale_daily_usage_is_not_returned_as_today(self):
        manager = types.SimpleNamespace(
            user_counts={},
            group_counts={},
            user_checkin_data={},
            daily_stats={"date": "2000-01-01", "users": {"user-1": 3}, "groups": {"group-1": 2}},
            get_preset_ref_stats=lambda: {},
        )
        payload = await self.DashboardApi(types.SimpleNamespace(data_mgr=manager)).get_usage()
        self.assertEqual(payload["daily_stats"]["users"], {})
        self.assertEqual(payload["daily_stats"]["groups"], {})


class DashboardReferencePreviewTest(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.DashboardApi = _load_module("dashboard_api", with_quart=True).LinghuiDashboardApi
        cls.DataManager = _load_module("data_manager").DataManager

    async def test_persona_preview_is_inlined_for_the_authenticated_plugin_page(self):
        output = io.BytesIO()
        Image.new("RGBA", (900, 640), (20, 180, 240, 180)).save(output, "PNG")

        with tempfile.TemporaryDirectory() as directory:
            manager = self.DataManager(pathlib.Path(directory), {})
            await manager.save_preset_ref_image("_persona_", output.getvalue())
            plugin = types.SimpleNamespace(
                conf={"custom_drawing_negative_prompt": "blurry, watermark"},
                data_mgr=manager,
            )

            payload = await self.DashboardApi(plugin).get_config()
            preview = payload["persona"]["reference_images"][0]
            self.assertTrue(preview.startswith("data:image/jpeg;base64,"))
            self.assertNotIn(str(manager.preset_ref_images_dir), preview)
            self.assertEqual(
                payload["prompt_tools"]["custom_drawing_negative_prompt"],
                "blurry, watermark",
            )

            image_data = base64.b64decode(preview.split(",", 1)[1])
            with Image.open(io.BytesIO(image_data)) as image:
                self.assertEqual(image.format, "JPEG")
                self.assertLessEqual(max(image.size), 560)


class GenerationHistoryStorageTest(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.DataManager = _load_module("data_manager").DataManager

    @staticmethod
    def _png_bytes() -> bytes:
        output = io.BytesIO()
        Image.new("RGB", (480, 300), (30, 170, 230)).save(output, "PNG")
        return output.getvalue()

    async def test_protected_success_record_survives_cleanup_until_unprotected(self):
        with tempfile.TemporaryDirectory() as directory:
            manager = self.DataManager(pathlib.Path(directory), {})
            record = await manager.save_generation_record(
                self._png_bytes(),
                prompt="cinematic portrait",
                user_id="10001",
                group_id="20002",
                model="image-model",
                preset="手办化",
                task_type="图生图",
            )
            self.assertIsNotNone(record)
            self.assertTrue(manager.get_generation_image_path(record).is_file())
            self.assertEqual(record["prompt"], "cinematic portrait")
            self.assertEqual(record["group_id"], "20002")
            preview_path = await manager.get_or_create_generation_preview(record)
            self.assertIsNotNone(preview_path)
            self.assertTrue(preview_path.is_file())
            with Image.open(preview_path) as preview:
                self.assertEqual(preview.format, "JPEG")
                self.assertLessEqual(max(preview.size), 440)

            manager.generation_history[0]["created_at"] = (
                datetime.now() - timedelta(days=10)
            ).isoformat(timespec="seconds")
            await manager.update_generation_record_flags(record["id"], favorite=True)
            protected_cleanup = await manager.cleanup_generation_cache(7)
            self.assertEqual(protected_cleanup["removed_records"], 0)
            self.assertEqual(len(manager.generation_history), 1)
            self.assertTrue(manager.get_generation_image_path(manager.generation_history[0]).is_file())

            await manager.update_generation_record_flags(record["id"], favorite=False, locked=True)
            locked_cleanup = await manager.cleanup_generation_cache(7)
            self.assertEqual(locked_cleanup["removed_records"], 0)
            self.assertEqual(len(manager.generation_history), 1)

            await manager.update_generation_record_flags(record["id"], locked=False)
            expired_cleanup = await manager.cleanup_generation_cache(7)
            self.assertEqual(expired_cleanup["removed_records"], 1)
            self.assertEqual(expired_cleanup["removed_previews"], 1)
            self.assertEqual(manager.generation_history, [])
            self.assertFalse(preview_path.exists())


    async def test_image_to_image_sources_are_cached_filtered_and_protected_with_the_output(self):
        first_source = self._png_bytes()
        second_stream = io.BytesIO()
        Image.new("RGB", (360, 480), (220, 80, 120)).save(second_stream, "PNG")

        with tempfile.TemporaryDirectory() as directory:
            manager = self.DataManager(pathlib.Path(directory), {})
            record = await manager.save_generation_record(
                self._png_bytes(),
                prompt="turn the source into a neon poster",
                user_id="10001",
                group_id="20002",
                task_type="image_to_image",
                reference_images=[first_source, second_stream.getvalue()],
            )
            self.assertIsNotNone(record)
            self.assertEqual(record["generation_kind"], "image_to_image")
            self.assertEqual(record["source_status"], "cached")
            self.assertEqual(record["source_count"], 2)

            stored = manager.generation_history[0]
            first_source_path = manager.get_generation_source_path(stored, 1)
            second_source_path = manager.get_generation_source_path(stored, 2)
            self.assertIsNotNone(first_source_path)
            self.assertIsNotNone(second_source_path)
            self.assertTrue(first_source_path.is_file())
            self.assertTrue(second_source_path.is_file())
            source_preview = await manager.get_or_create_generation_source_preview(stored, 1)
            self.assertIsNotNone(source_preview)
            self.assertTrue(source_preview.is_file())

            image_records, image_total, _, _ = await manager.get_generation_history_page(
                generation_kind="image_to_image"
            )
            text_records, text_total, _, _ = await manager.get_generation_history_page(
                generation_kind="text_to_image"
            )
            self.assertEqual(image_total, 1)
            self.assertEqual(len(image_records), 1)
            self.assertEqual(text_total, 0)
            self.assertEqual(text_records, [])

            stored["created_at"] = (datetime.now() - timedelta(days=10)).isoformat(timespec="seconds")
            await manager.update_generation_record_flags(record["id"], favorite=True)
            protected_cleanup = await manager.cleanup_generation_cache(7)
            self.assertEqual(protected_cleanup["removed_records"], 0)
            self.assertTrue(first_source_path.is_file())
            self.assertTrue(second_source_path.is_file())

            await manager.update_generation_record_flags(record["id"], favorite=False)
            expired_cleanup = await manager.cleanup_generation_cache(7)
            self.assertEqual(expired_cleanup["removed_records"], 1)
            self.assertEqual(expired_cleanup["removed_source_images"], 2)
            self.assertGreaterEqual(expired_cleanup["removed_source_previews"], 1)
            self.assertFalse(first_source_path.exists())
            self.assertFalse(second_source_path.exists())
            self.assertFalse(source_preview.exists())

    async def test_history_filters_can_combine_group_private_and_user_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            manager = self.DataManager(pathlib.Path(directory), {})
            for user_id, group_id, user_name, group_name in (
                ("user-1", "group-1", "Alice", "Group One"),
                ("user-2", "group-1", "Bob", "Group One"),
                ("user-1", "group-2", "Alice", "Group Two"),
                ("user-3", "", "Carol", ""),
            ):
                await manager.save_generation_record(
                    self._png_bytes(),
                    prompt=f"portrait for {user_id}",
                    user_id=user_id,
                    group_id=group_id,
                    user_name=user_name,
                    group_name=group_name,
                    task_type="文生图",
                )

            group_records, group_total, _, group_view = await manager.get_generation_history_page(
                group_filter="group-1"
            )
            self.assertEqual(group_total, 2)
            self.assertEqual({item["user_id"] for item in group_records}, {"user-1", "user-2"})
            self.assertEqual(group_view["summary"]["total"], 2)
            self.assertEqual(group_view["filter_options"]["users"], {"user-1": 1, "user-2": 1})

            user_records, user_total, _, user_view = await manager.get_generation_history_page(
                user_filter="user-1"
            )
            self.assertEqual(user_total, 2)
            self.assertEqual({item["group_id"] for item in user_records}, {"group-1", "group-2"})
            self.assertEqual(user_view["filter_options"]["groups"], {"group-1": 1, "group-2": 1})

            private_records, private_total, _, private_view = await manager.get_generation_history_page(
                group_filter="__private__"
            )
            self.assertEqual(private_total, 1)
            self.assertEqual(private_records[0]["user_id"], "user-3")
            self.assertEqual(private_view["filter_options"]["users"], {"user-3": 1})

            combined, combined_total, _, combined_view = await manager.get_generation_history_page(
                group_filter="group-1",
                user_filter="user-2",
            )
            self.assertEqual(combined_total, 1)
            self.assertEqual(combined[0]["user_id"], "user-2")
            self.assertEqual(combined_view["summary"]["total"], 1)


class IdentityLabelStorageTest(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.DataManager = _load_module("data_manager").DataManager

    @staticmethod
    def _png_bytes() -> bytes:
        output = io.BytesIO()
        Image.new("RGB", (32, 32), (20, 120, 220)).save(output, "PNG")
        return output.getvalue()

    async def test_names_are_display_labels_while_ids_and_history_snapshots_stay_stable(self):
        with tempfile.TemporaryDirectory() as directory:
            data_dir = pathlib.Path(directory)
            manager = self.DataManager(data_dir, {})
            await manager.update_identity_labels("10001", "First Nickname", "20002", "First Group")
            await manager.record_usage(
                "10001",
                "20002",
                user_name="Renamed User",
                group_name="Renamed Group",
            )
            record = await manager.save_generation_record(
                self._png_bytes(),
                prompt="portrait",
                user_id="10001",
                group_id="20002",
                user_name="Renamed User",
                group_name="Renamed Group",
                task_type="文生图",
            )

            self.assertEqual(manager.daily_stats["users"], {"10001": 1})
            self.assertEqual(manager.daily_stats["groups"], {"20002": 1})
            self.assertEqual(manager.get_identity_label_map()["users"], {"10001": "Renamed User"})
            self.assertEqual(manager.get_identity_label_map()["groups"], {"20002": "Renamed Group"})
            self.assertEqual(record["user_id"], "10001")
            self.assertEqual(record["group_id"], "20002")
            self.assertEqual(record["user_name"], "Renamed User")
            self.assertEqual(record["group_name"], "Renamed Group")

            await manager.update_identity_labels("10001", "Newest Nickname", "20002", "Newest Group")
            self.assertEqual(record["user_name"], "Renamed User")
            self.assertEqual(record["group_name"], "Renamed Group")

            reloaded = self.DataManager(data_dir, {})
            await reloaded.initialize()
            self.assertEqual(reloaded.get_user_display_name("10001"), "Newest Nickname")
            self.assertEqual(reloaded.get_group_display_name("20002"), "Newest Group")
            self.assertEqual(reloaded.generation_history[0]["user_name"], "Renamed User")
            self.assertEqual(reloaded.generation_history[0]["group_name"], "Renamed Group")


class DashboardGenerationHistoryTest(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.dashboard_module = _load_module("dashboard_api", with_quart=True)
        cls.DashboardApi = cls.dashboard_module.LinghuiDashboardApi
        cls.DataManager = _load_module("data_manager").DataManager

    async def test_history_returns_lazy_bridge_payloads_and_favorite_operation(self):
        output = io.BytesIO()
        Image.new("RGB", (800, 500), (100, 60, 220)).save(output, "PNG")

        with tempfile.TemporaryDirectory() as directory:
            manager = self.DataManager(pathlib.Path(directory), {})
            record = await manager.save_generation_record(
                output.getvalue(),
                prompt="a violet neon city",
                user_id="user-1",
                group_id="group-1",
                user_name="Alice",
                group_name="Example Group",
                model="test-model",
                channel_id="miku",
                channel_name="Miku 主渠道",
                task_type="文生图",
            )
            plugin = types.SimpleNamespace(
                conf={"generation_cache_retention_days": 7},
                data_mgr=manager,
            )
            api = self.DashboardApi(plugin)
            original_args = self.dashboard_module.request.args
            self.dashboard_module.request.args = {"limit": "24", "offset": "0"}
            try:
                payload = await api.generation_history()
            finally:
                self.dashboard_module.request.args = original_args

            self.assertTrue(payload["success"])
            self.assertEqual(payload["summary"]["groups"], 1)
            self.assertTrue(payload["records"][0]["has_prompt"])
            self.assertNotIn("prompt", payload["records"][0])
            self.assertEqual(payload["records"][0]["user_name"], "Alice")
            self.assertEqual(payload["records"][0]["group_name"], "Example Group")
            self.assertEqual(payload["records"][0]["channel_id"], "miku")
            self.assertEqual(payload["records"][0]["channel_name"], "Miku 主渠道")
            self.assertNotIn("preview", payload["records"][0])
            self.assertEqual(payload["filters"]["options"]["groups"][0]["name"], "Example Group")
            self.assertEqual(payload["filters"]["options"]["users"][0]["name"], "Alice")

            self.dashboard_module.request.args = {
                "limit": "24",
                "offset": "0",
                "group_id": "group-1",
                "user_id": "user-1",
            }
            try:
                filtered = await api.generation_history()
            finally:
                self.dashboard_module.request.args = original_args
            self.assertEqual(filtered["filters"]["group_id"], "group-1")
            self.assertEqual(filtered["filters"]["user_id"], "user-1")
            self.assertEqual(filtered["pagination"]["total"], 1)
            self.assertEqual(filtered["view_summary"]["total"], 1)

            self.dashboard_module.request.args = {"id": record["id"]}
            try:
                previewed = await api.generation_preview()
            finally:
                self.dashboard_module.request.args = original_args
            self.assertTrue(previewed["success"])
            self.assertTrue(previewed["preview"].startswith("data:image/jpeg;base64,"))
            preview_path = manager.get_generation_preview_path(record)
            self.assertIsNotNone(preview_path)
            self.assertTrue(preview_path.is_file())
            with Image.open(io.BytesIO(base64.b64decode(previewed["preview"].split(",", 1)[1]))) as preview:
                self.assertEqual(preview.format, "JPEG")
                self.assertLessEqual(max(preview.size), 440)

            self.dashboard_module.request.args = {"id": record["id"]}
            try:
                prompted = await api.generation_prompt()
            finally:
                self.dashboard_module.request.args = original_args
            self.assertTrue(prompted["success"])
            self.assertEqual(prompted["prompt"], "a violet neon city")

            self.dashboard_module.request.args = {"id": record["id"]}
            try:
                downloaded = await api.generation_download()
            finally:
                self.dashboard_module.request.args = original_args
            _, download_args = downloaded
            self.assertTrue(download_args["as_attachment"])
            self.assertTrue(download_args["attachment_filename"].startswith("linghui_"))

            async def body():
                return {"action": "favorite", "id": record["id"], "value": True}

            api._json_body = body
            updated = await api.generation_record()
            self.assertTrue(updated["success"])
            self.assertTrue(manager.generation_history[0]["favorite"])

            self.dashboard_module.request.args = {"limit": "24", "offset": "0", "favorite_only": "1"}
            try:
                favorites = await api.generation_history()
            finally:
                self.dashboard_module.request.args = original_args
            self.assertTrue(favorites["favorite_only"])
            self.assertEqual(favorites["pagination"]["total"], 1)
            self.assertTrue(favorites["records"][0]["favorite"])


    async def test_image_to_image_sources_are_lazy_and_legacy_records_are_honest(self):
        output = io.BytesIO()
        Image.new("RGB", (800, 500), (100, 60, 220)).save(output, "PNG")
        reference = io.BytesIO()
        Image.new("RGB", (500, 800), (30, 180, 120)).save(reference, "PNG")

        with tempfile.TemporaryDirectory() as directory:
            manager = self.DataManager(pathlib.Path(directory), {})
            record = await manager.save_generation_record(
                output.getvalue(),
                prompt="use the reference image",
                user_id="user-1",
                group_id="group-1",
                task_type="image_to_image",
                reference_images=[reference.getvalue()],
            )
            plugin = types.SimpleNamespace(
                conf={"generation_cache_retention_days": 7},
                data_mgr=manager,
            )
            api = self.DashboardApi(plugin)
            original_args = self.dashboard_module.request.args
            try:
                self.dashboard_module.request.args = {"limit": "24", "offset": "0", "mode": "image_to_image"}
                history = await api.generation_history()
                self.assertEqual(history["mode"], "image_to_image")
                self.assertEqual(history["pagination"]["total"], 1)
                self.assertEqual(history["records"][0]["source_status"], "cached")
                self.assertEqual(history["records"][0]["source_count"], 1)
                self.assertNotIn("source_images", history["records"][0])

                self.dashboard_module.request.args = {"id": record["id"]}
                sources = await api.generation_sources()
                self.assertTrue(sources["success"])
                self.assertEqual(sources["source_status"], "cached")
                self.assertEqual(len(sources["sources"]), 1)
                self.assertNotIn("preview", sources["sources"][0])

                self.dashboard_module.request.args = {"id": record["id"], "index": "1"}
                source_preview = await api.generation_source_preview()
                self.assertTrue(source_preview["preview"].startswith("data:image/jpeg;base64,"))
                source_download = await api.generation_source_download()
                _, download_args = source_download
                self.assertTrue(download_args["as_attachment"])
                self.assertIn("_source_1", download_args["attachment_filename"])

                await manager.save_preset_ref_image("legacy-preset", reference.getvalue())
                legacy = await manager.save_generation_record(
                    output.getvalue(),
                    prompt="old request",
                    user_id="user-2",
                    task_type="image_to_image",
                    preset="legacy-preset",
                )
                legacy_stored = manager.generation_history[0]
                legacy_stored["source_status"] = "legacy_unavailable"
                self.dashboard_module.request.args = {"id": legacy["id"]}
                legacy_sources = await api.generation_sources()
                self.assertEqual(legacy_sources["source_status"], "legacy_unavailable")
                self.assertIn("无法", legacy_sources["message"])
                self.assertEqual(len(legacy_sources["legacy_candidates"]), 1)
                self.assertIn("非本次历史原图", legacy_sources["legacy_candidates"][0]["label"])
            finally:
                self.dashboard_module.request.args = original_args


class ReferenceImageStorageTest(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.DataManager = _load_module("data_manager").DataManager

    async def test_reference_image_uses_an_extension_matching_its_actual_format(self):
        output = io.BytesIO()
        Image.new("RGB", (2, 2), "white").save(output, "JPEG")
        with tempfile.TemporaryDirectory() as directory:
            manager = self.DataManager(pathlib.Path(directory), {})
            filename = await manager.save_preset_ref_image("portrait", output.getvalue())
            self.assertTrue(filename.endswith(".jpg"))
            self.assertTrue((manager.preset_ref_images_dir / filename).is_file())

    async def test_generation_loader_normalizes_stored_webp_reference_to_png(self):
        if ".webp" not in Image.registered_extensions():
            self.skipTest("Pillow was built without WebP support")

        output = io.BytesIO()
        Image.new("RGBA", (1000, 1000), (120, 90, 220, 170)).save(output, "WEBP")
        with tempfile.TemporaryDirectory() as directory:
            manager = self.DataManager(pathlib.Path(directory), {})
            filename = await manager.save_preset_ref_image("_persona_", output.getvalue())
            self.assertTrue(filename.endswith(".webp"))

            prepared = await manager.load_preset_ref_images_bytes(
                "_persona_",
                normalize_for_generation=True,
            )

        self.assertEqual(len(prepared), 1)
        self.assertTrue(prepared[0].startswith(b"\x89PNG\r\n\x1a\n"))
        with Image.open(io.BytesIO(prepared[0])) as image:
            self.assertEqual(image.size, (1000, 1000))
            self.assertEqual(image.mode, "RGBA")


class CleanupFeedbackTest(unittest.IsolatedAsyncioTestCase):
    """无可清项时，清理接口必须解释原因而不是只回一串 0。"""

    @classmethod
    def setUpClass(cls):
        cls.DataManager = _load_module("data_manager").DataManager
        cls.DashboardApi = _load_module("dashboard_api", with_quart=True).LinghuiDashboardApi

    @staticmethod
    def _png_bytes() -> bytes:
        output = io.BytesIO()
        Image.new("RGB", (320, 200), (90, 40, 200)).save(output, "PNG")
        return output.getvalue()

    async def test_cleanup_reports_retention_state_when_nothing_expired(self):
        with tempfile.TemporaryDirectory() as directory:
            manager = self.DataManager(pathlib.Path(directory), {})
            record = await manager.save_generation_record(
                self._png_bytes(),
                prompt="fresh record",
                user_id="10001",
                group_id="20002",
                model="image-model",
            )
            self.assertIsNotNone(record)

            result = await manager.cleanup_generation_cache(7)
            self.assertEqual(result["removed_records"], 0)
            self.assertEqual(result["removed_images"], 0)
            self.assertEqual(result["removed_orphans"], 0)
            self.assertEqual(result["retention_days"], 7)
            self.assertEqual(result["remaining_records"], 1)
            self.assertEqual(result["protected_records"], 0)
            self.assertGreater(result["remaining_bytes"], 0)
            oldest = datetime.fromisoformat(result["oldest_created_at"])
            expiry = datetime.fromisoformat(result["next_expiry_at"])
            self.assertEqual((expiry - oldest).days, 7)
            self.assertEqual(len(manager.generation_history), 1)

            await manager.update_generation_record_flags(record["id"], favorite=True)
            protected = await manager.cleanup_generation_cache(7)
            self.assertEqual(protected["remaining_records"], 1)
            self.assertEqual(protected["protected_records"], 1)
            self.assertEqual(protected["oldest_created_at"], "")
            self.assertEqual(protected["next_expiry_at"], "")

    def _api(self, conf=None):
        plugin = types.SimpleNamespace(conf=dict(conf or {}))
        return self.DashboardApi(plugin)

    def test_idle_message_explains_why_nothing_was_removed(self):
        api = self._api({"generation_cache_retention_days": 7})
        message = api._cleanup_idle_message({
            "retention_days": 7,
            "remaining_records": 10,
            "protected_records": 0,
            "oldest_created_at": "2026-08-27T09:15:00",
            "next_expiry_at": "2026-09-03T09:15:00",
        })
        self.assertNotIn("已清理", message)
        self.assertIn("保留期 7 天", message)
        self.assertIn("现有 10 条记录", message)
        self.assertIn("08-27 09:15", message)
        self.assertIn("09-03 09:15", message)

    def test_idle_message_mentions_protected_records(self):
        api = self._api({"generation_cache_retention_days": 30})
        message = api._cleanup_idle_message({
            "retention_days": 30,
            "remaining_records": 4,
            "protected_records": 4,
            "oldest_created_at": "",
            "next_expiry_at": "",
        })
        self.assertIn("保留期 30 天", message)
        self.assertIn("4 条已收藏或锁定", message)
        self.assertNotIn("最早一条", message)

    def test_idle_message_handles_empty_cache(self):
        api = self._api({"generation_cache_retention_days": 7})
        message = api._cleanup_idle_message({"retention_days": 7, "remaining_records": 0})
        self.assertIn("空的", message)
        self.assertNotIn("已清理", message)

    def test_idle_message_falls_back_to_configured_retention(self):
        api = self._api({"generation_cache_retention_days": 21})
        message = api._cleanup_idle_message({"remaining_records": 2, "protected_records": 0})
        self.assertIn("保留期 21 天", message)


class PurgeUnprotectedHistoryTest(unittest.IsolatedAsyncioTestCase):
    """一键清空未收藏记录：未保护的内容连文件一起删掉，收藏与锁定必须留住。"""

    @classmethod
    def setUpClass(cls):
        cls.DataManager = _load_module("data_manager").DataManager
        cls.dashboard_module = _load_module("dashboard_api", with_quart=True)
        cls.DashboardApi = cls.dashboard_module.LinghuiDashboardApi

    @staticmethod
    def _png_bytes(color=(90, 40, 200)) -> bytes:
        output = io.BytesIO()
        Image.new("RGB", (320, 200), color).save(output, "PNG")
        return output.getvalue()

    @staticmethod
    def _stored(manager, record_id):
        return next(item for item in manager.generation_history if item["id"] == record_id)

    async def test_purge_drops_unprotected_records_and_keeps_protected_ones(self):
        with tempfile.TemporaryDirectory() as directory:
            manager = self.DataManager(pathlib.Path(directory), {})
            keeper = await manager.save_generation_record(
                self._png_bytes(),
                prompt="keep me",
                user_id="10001",
                group_id="20002",
                model="image-model",
            )
            locked = await manager.save_generation_record(
                self._png_bytes((20, 220, 160)),
                prompt="lock me",
                user_id="10001",
                group_id="20002",
                model="image-model",
            )
            doomed = await manager.save_generation_record(
                self._png_bytes((240, 90, 30)),
                prompt="drop me",
                user_id="10002",
                group_id="20002",
                model="image-model",
                task_type="image_to_image",
                reference_images=[self._png_bytes((250, 250, 40))],
            )
            self.assertIsNotNone(keeper)
            self.assertIsNotNone(locked)
            self.assertIsNotNone(doomed)

            await manager.update_generation_record_flags(keeper["id"], favorite=True)
            await manager.update_generation_record_flags(locked["id"], locked=True)

            keeper_path = manager.get_generation_image_path(self._stored(manager, keeper["id"]))
            locked_path = manager.get_generation_image_path(self._stored(manager, locked["id"]))
            doomed_record = self._stored(manager, doomed["id"])
            doomed_path = manager.get_generation_image_path(doomed_record)
            doomed_preview = await manager.get_or_create_generation_preview(doomed_record)
            doomed_source = manager.get_generation_source_path(doomed_record, 1)
            doomed_source_preview = await manager.get_or_create_generation_source_preview(doomed_record, 1)
            for path in (keeper_path, locked_path, doomed_path, doomed_preview, doomed_source, doomed_source_preview):
                self.assertIsNotNone(path)
                self.assertTrue(path.is_file())

            result = await manager.purge_unprotected_generation_history()

            self.assertEqual(result["total_before"], 3)
            self.assertEqual(result["removed_records"], 1)
            self.assertEqual(result["removed_images"], 1)
            self.assertEqual(result["removed_source_images"], 1)
            self.assertEqual(result["removed_previews"], 1)
            self.assertEqual(result["removed_source_previews"], 1)
            self.assertEqual(result["removed_orphans"], 0)
            self.assertEqual(result["failed_records"], 0)
            self.assertEqual(result["remaining_records"], 2)
            self.assertEqual(result["protected_records"], 2)
            self.assertGreater(result["freed_bytes"], 0)
            self.assertGreater(result["remaining_bytes"], 0)

            self.assertEqual(
                sorted(item["id"] for item in manager.generation_history),
                sorted([keeper["id"], locked["id"]]),
            )
            self.assertFalse(doomed_path.exists())
            self.assertFalse(doomed_preview.exists())
            self.assertFalse(doomed_source.exists())
            self.assertFalse(doomed_source_preview.exists())
            self.assertTrue(keeper_path.is_file())
            self.assertTrue(locked_path.is_file())

            again = await manager.purge_unprotected_generation_history()
            self.assertEqual(again["removed_records"], 0)
            self.assertEqual(again["removed_orphans"], 0)
            self.assertEqual(again["protected_records"], 2)
            self.assertEqual(len(manager.generation_history), 2)

    async def test_purge_sweeps_leftover_files_regardless_of_age(self):
        with tempfile.TemporaryDirectory() as directory:
            manager = self.DataManager(pathlib.Path(directory), {})
            record = await manager.save_generation_record(
                self._png_bytes(),
                prompt="locked record",
                user_id="10001",
                model="image-model",
            )
            await manager.update_generation_record_flags(record["id"], locked=True)

            stray_output = manager.generation_cache_dir / "stray_output.png"
            stray_output.write_bytes(self._png_bytes((5, 5, 5)))
            stray_preview = manager.generation_preview_cache_dir / "stray_preview.jpg"
            stray_preview.write_bytes(b"leftover-preview")
            stray_source = manager.generation_source_cache_dir / "stray_source.png"
            stray_source.write_bytes(self._png_bytes((7, 7, 7)))
            stray_source_preview = manager.generation_source_preview_cache_dir / "stray_source_preview.jpg"
            stray_source_preview.write_bytes(b"leftover-preview")

            result = await manager.purge_unprotected_generation_history()

            self.assertEqual(result["removed_records"], 0)
            self.assertEqual(result["removed_orphans"], 2)
            self.assertEqual(result["removed_previews"], 1)
            self.assertEqual(result["removed_source_previews"], 1)
            self.assertEqual(result["protected_records"], 1)
            self.assertFalse(stray_output.exists())
            self.assertFalse(stray_preview.exists())
            self.assertFalse(stray_source.exists())
            self.assertFalse(stray_source_preview.exists())
            self.assertEqual(len(manager.generation_history), 1)
            self.assertTrue(manager.get_generation_image_path(manager.generation_history[0]).is_file())

    async def test_purge_endpoint_requires_confirmation(self):
        with tempfile.TemporaryDirectory() as directory:
            manager = self.DataManager(pathlib.Path(directory), {})
            record = await manager.save_generation_record(
                self._png_bytes(),
                prompt="temporary record",
                user_id="10001",
                group_id="20002",
                model="image-model",
            )
            self.assertIsNotNone(record)
            plugin = types.SimpleNamespace(
                conf={"generation_cache_retention_days": 7},
                data_mgr=manager,
            )
            api = self.DashboardApi(plugin)

            async def unconfirmed_body():
                return {"action": "purge_unprotected"}

            api._json_body = unconfirmed_body
            payload, status = await api.generation_record()
            self.assertEqual(status, 400)
            self.assertFalse(payload["success"])
            self.assertIn("需要确认", payload["message"])
            self.assertEqual(len(manager.generation_history), 1)

            async def confirmed_body():
                return {"action": "purge_unprotected", "confirm": True}

            api._json_body = confirmed_body
            confirmed = await api.generation_record()
            self.assertTrue(confirmed["success"])
            self.assertEqual(confirmed["result"]["removed_records"], 1)
            self.assertEqual(confirmed["result"]["removed_total"], 1)
            self.assertEqual(confirmed["result"]["protected_records"], 0)
            self.assertIn("已清空 1 条未收藏记录", confirmed["message"])
            self.assertEqual(manager.generation_history, [])

    def _api(self, conf=None):
        plugin = types.SimpleNamespace(conf=dict(conf or {}))
        return self.DashboardApi(plugin)

    def test_purge_message_reports_what_was_deleted(self):
        message = self._api()._purge_result_message({
            "removed_records": 12,
            "removed_images": 12,
            "removed_source_images": 5,
            "removed_orphans": 3,
            "failed_records": 0,
            "freed_bytes": 5 * 1024 * 1024,
            "protected_records": 4,
        })
        self.assertIn("已清空 12 条未收藏记录", message)
        self.assertIn("12 张结果图", message)
        self.assertIn("5 张输入原图", message)
        self.assertIn("5.0 MB", message)
        self.assertIn("另清掉 3 个遗留文件", message)
        self.assertIn("保留 4 条已收藏或锁定的记录", message)
        self.assertTrue(message.endswith("。"))

    def test_purge_message_flags_records_that_could_not_be_deleted(self):
        message = self._api()._purge_result_message({
            "removed_records": 2,
            "removed_images": 2,
            "removed_source_images": 0,
            "removed_orphans": 0,
            "failed_records": 1,
            "freed_bytes": 900,
            "protected_records": 0,
        })
        self.assertIn("当前已没有其他记录", message)
        self.assertIn("1 条因文件被占用暂未删除", message)
        self.assertIn("900 B", message)

    def test_purge_message_explains_each_empty_case(self):
        api = self._api()
        orphan_only = api._purge_result_message({"removed_records": 0, "removed_orphans": 6})
        self.assertIn("没有未收藏记录需要清空", orphan_only)
        self.assertIn("6 个", orphan_only)

        all_protected = api._purge_result_message({
            "removed_records": 0,
            "removed_orphans": 0,
            "protected_records": 9,
        })
        self.assertIn("都已收藏或锁定", all_protected)

        empty = api._purge_result_message({
            "removed_records": 0,
            "removed_orphans": 0,
            "protected_records": 0,
        })
        self.assertIn("空的", empty)

    def test_friendly_size_scales_units_and_tolerates_bad_input(self):
        api = self._api()
        self.assertEqual(api._friendly_size(0), "0 B")
        self.assertEqual(api._friendly_size(512), "512 B")
        self.assertEqual(api._friendly_size(1024), "1.0 KB")
        self.assertEqual(api._friendly_size(1536), "1.5 KB")
        self.assertEqual(api._friendly_size(3 * 1024 * 1024), "3.0 MB")
        self.assertEqual(api._friendly_size(None), "0 B")
        self.assertEqual(api._friendly_size("bad"), "0 B")
        self.assertEqual(api._friendly_size(-5), "0 B")


class PresetProvenanceTest(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.DataManager = _load_module("data_manager").DataManager
        cls.DashboardApi = _load_module("dashboard_api", with_quart=True)
        schema = flatten_schema(json.loads((ROOT / "_conf_schema.json").read_text(encoding="utf-8")))
        cls.shipped_entries = list(schema["prompt_list"]["default"])
        first_name, first_prompt = cls.shipped_entries[0].split(":", 1)
        cls.first_name = first_name.strip()
        cls.first_prompt = first_prompt.strip()
        cls.second_name = cls.shipped_entries[1].split(":", 1)[0].strip()

    async def _manager(self, directory, config):
        manager = self.DataManager(pathlib.Path(directory), config)
        await manager.initialize()
        return manager

    async def test_shipped_edited_and_custom_presets_are_told_apart(self):
        with tempfile.TemporaryDirectory() as directory:
            config = {
                "prompt_list": list(self.shipped_entries) + ["我的夕阳:golden hour, warm rim light"],
            }
            manager = await self._manager(directory, config)
            self.assertEqual(manager.preset_source(self.first_name), "default")
            self.assertEqual(manager.preset_source("我的夕阳"), "custom")

            config["prompt_list"] = [f"{self.first_name}:completely rewritten prompt"]
            manager.reload_prompts()
            self.assertEqual(manager.preset_source(self.first_name), "modified")

    async def test_legacy_command_names_fall_back_to_real_prompts_not_a_placeholder(self):
        with tempfile.TemporaryDirectory() as directory:
            manager = await self._manager(directory, {"prompt_list": []})
            self.assertIn("手办化", manager.prompt_map)
            for name, prompt in manager.prompt_map.items():
                self.assertNotEqual(prompt, "[内置预设]", name)
                self.assertTrue(prompt.strip(), name)
            self.assertEqual(manager.preset_source("手办化"), "default")

    async def test_full_width_colon_and_non_string_entries_are_tolerated(self):
        with tempfile.TemporaryDirectory() as directory:
            manager = await self._manager(directory, {
                "prompt_list": ["全角预设：wide colon prompt", None, 42, "", "半角预设:narrow colon prompt"],
            })
            self.assertEqual(manager.get_prompt("全角预设"), "wide colon prompt")
            self.assertEqual(manager.get_prompt("半角预设"), "narrow colon prompt")
            self.assertEqual(manager.preset_source("全角预设"), "custom")

    async def test_preset_overview_reports_names_sources_and_attachments(self):
        with tempfile.TemporaryDirectory() as directory:
            manager = await self._manager(directory, {"prompt_list": ["甲:alpha prompt", "乙:beta prompt"]})
            manager.preset_ref_images["甲"] = ["one.png", "two.png"]
            rows = {row["name"]: row for row in manager.preset_overview()}
            self.assertEqual([row["name"] for row in manager.preset_overview()], sorted(rows))
            self.assertEqual(rows["甲"]["prompt"], "alpha prompt")
            self.assertEqual(rows["甲"]["source"], "custom")
            self.assertEqual(rows["甲"]["ref_images"], 2)
            self.assertFalse(rows["甲"]["has_sample"])
            self.assertEqual(rows["乙"]["ref_images"], 0)

    async def test_dashboard_preset_rows_carry_the_same_provenance(self):
        with tempfile.TemporaryDirectory() as directory:
            entries = [self.shipped_entries[0], f"{self.second_name}:reworded", "自建:mine"]
            manager = await self._manager(directory, {"prompt_list": entries})
            plugin = types.SimpleNamespace(conf={"prompt_list": entries}, data_mgr=manager)
            api = self.DashboardApi.LinghuiDashboardApi(plugin)
            rows = {row["name"]: row["source"] for row in api._preset_rows()}
            self.assertEqual(rows[self.first_name], "default")
            self.assertEqual(rows["自建"], "custom")
            self.assertEqual(rows[self.second_name], "modified")


if __name__ == "__main__":
    unittest.main()
