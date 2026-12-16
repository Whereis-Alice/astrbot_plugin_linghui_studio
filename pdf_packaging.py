"""PDF naming, image collection, and non-blocking PDF packaging helpers."""

from __future__ import annotations

import asyncio
import os
import re
import uuid
from datetime import datetime
from pathlib import Path
from typing import List, Tuple

from astrbot import logger
from astrbot.core.message.components import Plain
from astrbot.core.platform.astr_message_event import AstrMessageEvent


class PdfPackagingMixin:
    """Mixin providing batch image merging and PDF packaging for LinghuiStudioPlugin."""

    def _merge_batch_image_urls(self, current_urls: List[str], context_image_sources: List[Tuple[str, List[str]]],
                                max_images: int = 10, prefer_current: bool = True) -> List[str]:
        """
        批量任务统一的图片顺序整理逻辑：
        1. 优先使用当前消息中的图片，保持用户发送顺序
        2. 当前消息没有图片时，再回退到上下文中的历史图片
        3. 全程过滤头像/无效来源并去重
        """
        all_image_urls = []
        seen_urls = set()

        def add_url(url: str):
            if not self.img_mgr._is_probably_valid_source(url):
                return
            if url in seen_urls:
                return
            seen_urls.add(url)
            all_image_urls.append(url)

        has_current_inputs = bool(current_urls) and prefer_current

        if has_current_inputs:
            for url in current_urls:
                add_url(url)
        else:
            for _, urls in reversed(context_image_sources):
                for url in urls:
                    add_url(url)

            # 上面是从最新消息开始收集，为了让最终处理顺序符合用户看到的时间线，这里反转回来
            all_image_urls.reverse()

        if max_images > 0:
            all_image_urls = all_image_urls[:max_images]

        return all_image_urls

    def _normalize_pdf_filename(self, filename: str, fallback: str = "图片合集") -> str:
        """清理并规范化 PDF 文件名。"""
        text = str(filename or "").strip()

        text = re.sub(r"\s+", " ", text)
        text = re.sub(r"[\\/:*?\"<>|\r\n\t]+", "_", text)
        text = re.sub(r"\.pdf\s*$", "", text, flags=re.IGNORECASE)
        text = text.strip(" ._，。；;、\"'“”‘’()（）[]【】<>《》")

        if len(text) > 40:
            text = text[:40].rstrip(" ._")

        return text or fallback

    def _extract_explicit_pdf_filename(self, text: str = "") -> str:
        """从用户文本中提取明确指定的 PDF 文件名。"""
        raw = str(text or "").strip()
        if not raw:
            return ""

        normalized = raw.replace("\n", " ").replace("\r", " ")
        normalized = re.sub(r"\s+", " ", normalized).strip()

        patterns = [
            r"(?:pdf|PDF)\s*(?:名字|名称|文件名)?\s*(?:叫|是|为|命名为|命名成)\s*[：: ]*\s*[\"“”']?([^\"“”'\s]+(?:\.pdf)?)",
            r"(?:文件名|名称|名字)\s*(?:叫|是|为|命名为|命名成)\s*[：: ]*\s*[\"“”']?([^\"“”'\s]+(?:\.pdf)?)",
            r"(?:输出为|保存为|导出为|打包为)\s*[\"“”']?([^\"“”'\s]+(?:\.pdf)?)",
            r"[\"“”']([^\"“”']+?\.pdf)[\"“”']",
            r"\b([A-Za-z0-9_\-\u4e00-\u9fff]+\.pdf)\b",
        ]

        for pattern in patterns:
            match = re.search(pattern, normalized, flags=re.IGNORECASE)
            if not match:
                continue

            candidate = self._normalize_pdf_filename(match.group(1))
            if candidate:
                return candidate

        return ""

    def _guess_pdf_topic_name(self, prompt: str = "", preset_name: str = "") -> str:
        """在未指定文件名时，尽量生成简短且符合任务语义的名字，而不是直接使用整段提示词。"""
        raw_text = str(prompt or "").strip()
        normalized = raw_text.replace("\n", " ").replace("\r", " ")
        normalized = re.sub(r"\s+", " ", normalized).strip()

        preset_text = "" if str(preset_name or "").strip() in {"", "自定义", "编辑", "edit", "custom"} else str(
            preset_name).strip()

        # 1. 先按明显任务类型命名
        keyword_map = [
            (["漫画", "翻译", "日语", "汉化"], "漫画翻译"),
            (["手办", "手办化"], "手办化"),
            (["批量", "全部处理"], "批量处理"),
            (["打包", "pdf", "PDF"], "图片合集"),
            (["换装", "换衣", "穿搭"], "换装图集"),
            (["写真", "自拍"], "写真合集"),
        ]
        lowered = normalized.lower()
        for keywords, title in keyword_map:
            if any(keyword.lower() in lowered for keyword in keywords):
                if title == "批量处理" and preset_text:
                    return f"{preset_text}结果"
                return title

        # 2. 预设名优先作为简短标题
        if preset_text:
            return f"{preset_text}结果"

        # 3. 从文本里提取少量核心词，避免直接整句当文件名
        cleanup_patterns = [
            r"Additional requirements:\s*",
            r"Edit the image according to the following instructions:\s*",
            r"(?:帮我|给我|把|将|麻烦|请)\s*",
            r"(?:打包成?|合成|整理成?)\s*pdf",
            r"(?:名字|名称|文件名).*$",
        ]
        candidate = normalized
        for pattern in cleanup_patterns:
            candidate = re.sub(pattern, "", candidate, flags=re.IGNORECASE).strip()

        chunks = re.split(r"[，。,.、；;：:\-—_\s]+", candidate)
        stop_words = {
            "的", "了", "呢", "啊", "呀", "吧", "一下", "一个", "一些", "这个", "那个",
            "图片", "图", "照片", "处理", "生成", "结果", "合集", "pdf", "PDF"
        }

        picked = []
        for chunk in chunks:
            chunk = self._normalize_pdf_filename(chunk, fallback="")
            if not chunk:
                continue
            if chunk in stop_words:
                continue
            if len(chunk) <= 1:
                continue
            picked.append(chunk)
            if len(picked) >= 2:
                break

        if picked:
            return "".join(picked)[:16]

        return "图片合集"

    def _build_pdf_filename_hint(self, prompt: str = "", preset_name: str = "", count: int = 0) -> str:
        """根据用户批量请求生成更自然的 PDF 文件名提示，优先使用明确指定的名字。"""
        explicit_name = self._extract_explicit_pdf_filename(prompt)
        if explicit_name:
            return f"{explicit_name}.pdf"

        text = self._guess_pdf_topic_name(prompt=prompt, preset_name=preset_name)
        text = self._normalize_pdf_filename(text)

        if count > 0 and not re.search(r"\d+\s*张", text) and text not in {"漫画翻译", "图片合集"}:
            text = f"{text}{count}张"

        return f"{text}.pdf"

    async def _gather_images_for_pdf(self, event: AstrMessageEvent, max_images: int = 10,
                                     wait_for_generation: bool = True) -> List[bytes]:
        """
        收集用于打包 PDF 的图片；当图片可能仍在后台生成时，等待一段时间直到图片数量稳定。

        Args:
            event: 消息事件
            max_images: 最多收集的图片数量，<=0 表示不限制
            wait_for_generation: 是否等待后台图片生成完成

        Returns:
            图片字节列表
        """

        async def collect_once() -> List[bytes]:
            images_bytes = []
            session_id = event.unified_msg_origin
            sender_id = norm_id(event.get_sender_id())

            # 0. 如果当前会话里已经有本轮成功生成结果，优先只打包这些结果，
            # 避免把源图、历史图或群里其他人中途发送的图片混进来。
            # 1. 先从上下文获取（包含 Bot 发出的图片）
            image_sources = await self._collect_images_from_context(
                session_id,
                count=30,
                include_bot=True,
                sender_id=sender_id
            )
            all_urls = []
            seen_urls = set()

            for _, urls in reversed(image_sources):
                for url in urls:
                    if not self.img_mgr._is_probably_valid_source(url):
                        continue
                    if url not in seen_urls:
                        all_urls.append(url)
                        seen_urls.add(url)

            if max_images > 0:
                all_urls = all_urls[:max_images]

            all_urls.reverse()

            for url in all_urls:
                try:
                    img_b = await self.img_mgr.load_bytes(url)
                    if img_b and len(img_b) > 0:
                        images_bytes.append(img_b)
                except Exception as e:
                    logger.error(f"收集 PDF 图片时下载失败 {url[:20]}: {e}")

            # 2. 再提取当前消息中的图片（包括引用）
            bot_id = self._get_bot_id(event)
            current_images = await self.img_mgr.extract_images_from_event(event, ignore_id=bot_id, context=self.context)
            images_bytes.extend([b for b in current_images if b and len(b) > 0])

            # 按内容去重（从后往前保留最新）
            unique_images = []
            seen_hashes = set()
            for img in reversed(images_bytes):
                img_hash = hash(img)
                if img_hash not in seen_hashes:
                    unique_images.append(img)
                    seen_hashes.add(img_hash)

            unique_images.reverse()

            # 最终再次严格按 max_images 截断
            if max_images > 0:
                unique_images = unique_images[-max_images:]

            return unique_images

        if not wait_for_generation:
            return await collect_once()

        max_wait_seconds = max(0, self.conf.get("pdf_wait_timeout", 30))
        poll_interval = max(1, self.conf.get("pdf_wait_poll_interval", 2))
        stable_rounds_required = max(1, self.conf.get("pdf_wait_stable_rounds", 2))

        waited = 0
        last_count = -1
        stable_rounds = 0
        latest_images = []

        while waited <= max_wait_seconds:
            latest_images = await collect_once()
            current_count = len(latest_images)

            pending_count = await self._get_pending_generation_count(event.unified_msg_origin)

            # 达到数量上限时，只有确认后台已经全部完成才结束等待
            if max_images > 0 and current_count >= max_images and pending_count == 0:
                break

            # 只有在后台没有待完成生成任务时，才允许按“数量稳定”判断结束
            if pending_count == 0 and current_count > 0 and current_count == last_count:
                stable_rounds += 1
                if stable_rounds >= stable_rounds_required:
                    break
            else:
                stable_rounds = 0

            last_count = current_count

            if waited >= max_wait_seconds:
                break

            await asyncio.sleep(poll_interval)
            waited += poll_interval

        return latest_images


    async def _pack_and_send_pdf(self, event: AstrMessageEvent, images_bytes: List[bytes],
                                 success_prefix: str = "✅ 成功将图片打包为 PDF",
                                 filename_hint: str = "") -> Tuple[bool, str]:
        """独立执行图片打包为 PDF 并发送，不依赖大模型处理逻辑"""
        tmp_path = ""
        try:
            valid_images = [img for img in images_bytes if isinstance(img, bytes) and len(img) > 0]
            if not valid_images:
                return False, "没检测到有效的图片。"

            pdf_bytes = await asyncio.to_thread(self.img_mgr.images_to_pdf, valid_images)
            if not pdf_bytes:
                return False, "打包 PDF 失败了，可能图片格式不支持。"

            import uuid
            import os
            from astrbot.core.message.components import File

            filename = (filename_hint or "").strip()
            if not filename:
                filename = f"images_packed_{uuid.uuid4().hex[:6]}.pdf"
            elif not filename.lower().endswith(".pdf"):
                filename = f"{filename}.pdf"

            tmp_path = os.path.join(self.data_mgr.data_dir, filename)
            await asyncio.to_thread(Path(tmp_path).write_bytes, pdf_bytes)

            await event.send(event.chain_result(
                [File(name=filename, file=tmp_path), Plain(f"\n{success_prefix}（共 {len(valid_images)} 张）")]))
            return True, f"成功将 {len(valid_images)} 张图片打包为 PDF"
        except Exception as e:
            logger.error(f"独立打包 PDF 异常: {e}", exc_info=True)
            return False, f"{self._mask_llm_error(e, '打包 PDF 失败了，请稍后再试。')}"
        finally:
            await self._cleanup_temp_file(tmp_path)

