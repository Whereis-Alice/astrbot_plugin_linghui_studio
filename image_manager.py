import io
import asyncio
import aiohttp
import base64
import ssl
import re
import inspect
from typing import List, Tuple, Optional
from pathlib import Path
from PIL import Image as PILImage, ImageFont, ImageDraw
from astrbot.core.platform.astr_message_event import AstrMessageEvent
from astrbot.core.message.components import At, Image, Plain, Reply
from astrbot import logger


class ImageManager:
    DEFAULT_FONT_FILENAME = "NotoSansCJKsc-Regular.otf"
    DEFAULT_FONT_URLS = (
        "https://raw.githubusercontent.com/notofonts/noto-cjk/main/Sans/OTF/SimplifiedChinese/NotoSansCJKsc-Regular.otf",
        "https://cdn.jsdelivr.net/gh/notofonts/noto-cjk@main/Sans/OTF/SimplifiedChinese/NotoSansCJKsc-Regular.otf",
    )

    def __init__(self, config: dict):
        self.proxy = None
        self.max_retries = config.get("download_retries", 3)
        self.timeout = config.get("result_image_download_timeout", 45)
        self.table_quality = config.get("preset_table_quality", "高清")
        self.table_columns = config.get("preset_table_columns", 5)
        self._font_download_lock = asyncio.Lock()
        self._font_install_task: Optional[asyncio.Task] = None

    async def _download_image(self, url: str, timeout: Optional[int] = None) -> bytes | None:
        """通用下载逻辑"""
        for i in range(self.max_retries + 1):
            try:
                ssl_ctx = ssl.create_default_context()
                ssl_ctx.check_hostname = False
                ssl_ctx.verify_mode = ssl.CERT_NONE

                async with aiohttp.ClientSession(connector=aiohttp.TCPConnector(ssl=ssl_ctx)) as session:
                    async with session.get(url, proxy=self.proxy, timeout=timeout or self.timeout) as resp:
                        resp.raise_for_status()
                        return await resp.read()
            except Exception:
                if i < self.max_retries:
                    await asyncio.sleep(1)
        return None

    def _is_font_file_usable(self, font_path: Path) -> bool:
        try:
            ImageFont.truetype(str(font_path), 16)
            return True
        except Exception:
            return False

    def _remove_file_if_exists(self, file_path: Path):
        try:
            if file_path.exists():
                file_path.unlink()
        except Exception:
            pass

    def _get_font_target_path(self, data_dir: Path) -> Path:
        font_dir = Path(data_dir) / "fonts"
        font_dir.mkdir(parents=True, exist_ok=True)
        return font_dir / self.DEFAULT_FONT_FILENAME

    def _on_font_install_task_done(self, task: asyncio.Task):
        if task.cancelled():
            logger.warning("Preset table font background install task was cancelled")
        else:
            try:
                exc = task.exception()
                if exc:
                    logger.warning(f"Preset table font background install task failed: {exc}")
            except Exception as e:
                logger.warning(f"Preset table font background install task ended unexpectedly: {e}")

        if self._font_install_task is task:
            self._font_install_task = None

    def schedule_default_font_install(self, data_dir: Path):
        if self._font_install_task and not self._font_install_task.done():
            return

        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return

        self._font_install_task = loop.create_task(self.ensure_default_font(data_dir))
        self._font_install_task.add_done_callback(self._on_font_install_task_done)

    async def get_cached_font_path(self, data_dir: Path) -> str | None:
        target_path = self._get_font_target_path(data_dir)

        if target_path.exists() and await asyncio.to_thread(self._is_font_file_usable, target_path):
            return str(target_path)

        if target_path.exists():
            logger.warning(f"Preset table font cache is invalid, removing: {target_path}")
            await asyncio.to_thread(self._remove_file_if_exists, target_path)

        return None

    async def ensure_default_font(self, data_dir: Path) -> str | None:
        target_path = self._get_font_target_path(data_dir)

        if target_path.exists() and await asyncio.to_thread(self._is_font_file_usable, target_path):
            return str(target_path)

        async with self._font_download_lock:
            if target_path.exists() and await asyncio.to_thread(self._is_font_file_usable, target_path):
                return str(target_path)

            if target_path.exists():
                logger.warning(f"Preset table font cache is invalid, removing and re-downloading: {target_path}")
                await asyncio.to_thread(self._remove_file_if_exists, target_path)

            tmp_path = target_path.with_name(f"{target_path.stem}.download{target_path.suffix}")
            download_timeout = max(int(self.timeout), 180)

            for url in self.DEFAULT_FONT_URLS:
                try:
                    logger.info(f"Preset table font missing, downloading from: {url}")
                    font_bytes = await self._download_image(url, timeout=download_timeout)
                    if not font_bytes or len(font_bytes) < 1024 * 1024:
                        continue

                    await asyncio.to_thread(tmp_path.write_bytes, font_bytes)
                    if not await asyncio.to_thread(self._is_font_file_usable, tmp_path):
                        continue

                    await asyncio.to_thread(tmp_path.replace, target_path)
                    logger.info(f"Preset table font ready: {target_path}")
                    return str(target_path)
                except Exception as e:
                    logger.warning(f"Download preset table font failed from {url}: {e}")
                finally:
                    if tmp_path.exists():
                        try:
                            tmp_path.unlink()
                        except Exception:
                            pass

        logger.error(
            "Preset table font download failed. The plugin will automatically retry installation on the next startup "
            "or the next preset-table render request. Docker users should ensure the container can access one of the configured font URLs."
        )
        return None

    def _optimize_output_image_sync(self, raw: bytes) -> bytes:
        """对结果图做更积极的发送前压缩，降低平台上传耗时。"""
        if not raw or len(raw) < 700_000:
            return raw

        try:
            with PILImage.open(io.BytesIO(raw)) as img:
                if getattr(img, "is_animated", False):
                    return raw
                working = img.copy()
                width, height = working.size

                # 更积极地下采样，优先缩短上传时间
                max_side = 1600 if len(raw) < 3_000_000 else 1280
                if width > max_side or height > max_side:
                    working.thumbnail((max_side, max_side), PILImage.Resampling.LANCZOS)

                # 判断是否真的需要透明通道
                has_alpha_band = "A" in working.getbands()
                needs_alpha = False
                if has_alpha_band:
                    try:
                        alpha = working.getchannel("A")
                        alpha_min, alpha_max = alpha.getextrema()
                        needs_alpha = alpha_min < 255 or alpha_max < 255
                    except Exception:
                        needs_alpha = True

                candidates = []

                # 候选1：如果不需要透明，优先转 JPEG
                if not needs_alpha:
                    rgb = working.convert("RGB")
                    for quality in (85, 78, 72):
                        out = io.BytesIO()
                        rgb.save(
                            out,
                            format="JPEG",
                            quality=quality,
                            optimize=True,
                            progressive=True,
                            subsampling=1 if quality >= 80 else 2,
                        )
                        candidates.append(("JPEG", quality, out.getvalue()))
                else:
                    # 候选2：保留透明时，尽量压缩 PNG
                    rgba = working.convert("RGBA")
                    for compress_level in (9,):
                        out = io.BytesIO()
                        rgba.save(
                            out,
                            format="PNG",
                            optimize=True,
                            compress_level=compress_level,
                        )
                        candidates.append(("PNG", compress_level, out.getvalue()))

                if not candidates:
                    return raw

                # 先取最小候选
                best_format, best_level, best_data = min(candidates, key=lambda x: len(x[2]))

                # 如果仍然偏大，再做一次更强缩放兜底
                target_limit = 900_000
                if len(best_data) > target_limit:
                    fallback = working.copy()
                    fallback.thumbnail((1280, 1280), PILImage.Resampling.LANCZOS)

                    if not needs_alpha:
                        fallback = fallback.convert("RGB")
                        out = io.BytesIO()
                        fallback.save(
                            out,
                            format="JPEG",
                            quality=68,
                            optimize=True,
                            progressive=True,
                            subsampling=2,
                        )
                        best_format, best_level, best_data = "JPEG", 68, out.getvalue()
                    else:
                        out = io.BytesIO()
                        fallback.convert("RGBA").save(
                            out,
                            format="PNG",
                            optimize=True,
                            compress_level=9,
                        )
                        best_format, best_level, best_data = "PNG", 9, out.getvalue()

                if best_data and len(best_data) < len(raw):
                    logger.info(
                        f"结果图发送前已压缩: {len(raw) / 1024:.1f}KB -> {len(best_data) / 1024:.1f}KB "
                        f"| format={best_format} level={best_level}"
                    )
                    return best_data
        except Exception as e:
            logger.warning(f"Output image optimize failed: {e}")

        return raw

    async def optimize_output_image(self, raw: bytes) -> bytes:
        return await asyncio.to_thread(self._optimize_output_image_sync, raw)

    def _extract_first_frame_sync(self, raw: bytes) -> bytes:
        """(同步) 提取第一帧、转PNG并压缩"""
        try:
            with PILImage.open(io.BytesIO(raw)) as img:
                # 统一转换为 RGBA PNG，解决很多兼容性问题
                if getattr(img, "is_animated", False):
                    img.seek(0)
                img_conv = img.convert("RGBA")
                
                # [新增] 限制最大边长为 1568 (Gemini/OpenAI Pro Vision 推荐值)
                # 超过此尺寸只会增加 Tokens 消耗和延迟，对生成质量帮助不大
                max_side = 1568
                w, h = img_conv.size
                if w > max_side or h > max_side:
                    ratio = min(max_side / w, max_side / h)
                    new_size = (int(w * ratio), int(h * ratio))
                    img_conv = img_conv.resize(new_size, PILImage.Resampling.LANCZOS)
                
                out = io.BytesIO()
                # 使用 PNG 压缩优化 (optimize=True 比较耗时，为了速度改为 False，仅依靠Resize减小体积)
                img_conv.save(out, format="PNG")
                return out.getvalue()
        except Exception as e:
            logger.warning(f"Image conversion/resize failed: {e}")
            return raw

    def _is_avatar_source(self, src: str) -> bool:
        """判断一个来源是否明显是平台头像，而不是用户主动发送的图片"""
        if src is None:
            return False

        try:
            text = str(src).strip().lower()
        except Exception:
            return False

        if not text:
            return False

        avatar_keywords = [
            "qlogo.cn",
            "q1.qlogo.cn",
            "q2.qlogo.cn",
            "q3.qlogo.cn",
            "q4.qlogo.cn",
            "thirdqq.qlogo.cn",
            "headimg",
            "/avatar",
            "useravatar",
            "getavatar",
        ]
        return any(keyword in text for keyword in avatar_keywords)

    def _is_probably_valid_source(self, src: str) -> bool:
        """判断一个图片来源字符串是否值得继续尝试加载"""
        if src is None:
            return False

        try:
            src = str(src).strip()
        except Exception:
            return False

        if not src:
            return False

        if self._is_avatar_source(src):
            return False

        if src.startswith("http://") or src.startswith("https://") or src.startswith("base64://"):
            return True

        if len(src) < 512:
            try:
                return Path(src).is_file()
            except Exception:
                return False

        return False

    async def _resolve_bot_for_context(self, context):
        """兼容不同 AstrBot 版本的 Context/Bot 获取方式"""
        if not context:
            return None

        candidate_attrs = [
            "get_bot",
            "get_robot",
            "get_adapter",
            "get_client",
            "bot",
            "robot",
            "adapter",
            "client",
        ]

        for attr_name in candidate_attrs:
            if not hasattr(context, attr_name):
                continue

            try:
                target = getattr(context, attr_name)
                value = target() if callable(target) else target
                if inspect.isawaitable(value):
                    value = await value
                if value:
                    return value
            except Exception:
                continue

        return None

    async def _fetch_reply_components(self, context, reply_id) -> list:
        """尝试从上下文/机器人中获取被回复消息的组件列表"""
        if not context or not reply_id:
            return []

        bot = await self._resolve_bot_for_context(context)
        if not bot:
            return []

        for method_name in ("get_message", "fetch_message", "get_msg", "get_reply_message"):
            if not hasattr(bot, method_name):
                continue

            try:
                method = getattr(bot, method_name)
                result = method(reply_id)
                if inspect.isawaitable(result):
                    result = await result

                if not result:
                    continue

                if hasattr(result, "message_obj") and hasattr(result.message_obj, "message"):
                    return list(result.message_obj.message)
                if hasattr(result, "message"):
                    return list(result.message)
                if isinstance(result, list):
                    return result
            except Exception:
                continue

        return []

    async def load_raw_bytes(self, src: str) -> bytes | None:
        """加载原始字节（本地/URL/Base64），不做图片解析或格式转换"""
        raw = None
        loop = asyncio.get_running_loop()

        try:
            src = str(src).strip()
            if not src:
                return None

            is_local_file = False
            if len(src) < 512 and not src.startswith("http") and not src.startswith("base64://"):
                try:
                    if Path(src).is_file():
                        is_local_file = True
                except Exception:
                    pass

            if src.startswith("http"):
                raw = await self._download_image(src)
            elif src.startswith("base64://"):
                raw = await loop.run_in_executor(None, base64.b64decode, src[9:])
            elif is_local_file:
                raw = await loop.run_in_executor(None, Path(src).read_bytes)
            else:
                logger.debug(f"跳过无效图片来源: {src[:80]}")
                return None

            return raw
        except Exception as e:
            logger.error(f"Failed to load raw bytes from {src[:50]}...: {e}")
            return None

    async def load_bytes(self, src: str) -> bytes | None:
        """加载图片数据（本地/URL/Base64）- 纯异步封装"""
        loop = asyncio.get_running_loop()

        try:
            raw = await self.load_raw_bytes(src)
            if raw:
                # 图片处理(PIL)放入线程池，防止阻塞
                return await loop.run_in_executor(None, self._extract_first_frame_sync, raw)
        except Exception as e:
            logger.error(f"Failed to load bytes from {src[:50]}...: {e}")

        return None

    async def get_avatar(self, user_id: str) -> bytes | None:
        user_id = str(user_id or "").strip()
        if not re.fullmatch(r"[0-9]{1,20}", user_id) or int(user_id) == 0:
            return None
        for url in (
            f"https://q1.qlogo.cn/g?b=qq&nk={user_id}&s=640",
            f"https://q.qlogo.cn/headimg_dl?dst_uin={user_id}&spec=640&img_type=jpg",
        ):
            raw = await self._download_image(url)
            if raw and await asyncio.to_thread(self._is_readable_image, raw):
                return await asyncio.to_thread(self._extract_first_frame_sync, raw)
        return None

    @staticmethod
    def _is_readable_image(raw: bytes) -> bool:
        """Reject error pages even when the avatar endpoint returns HTTP 200."""
        try:
            with PILImage.open(io.BytesIO(raw)) as image:
                image.verify()
            return True
        except Exception:
            return False

    def images_to_pdf(self, images_bytes: List[bytes]) -> bytes:
        """将多张图片字节打包为单个 PDF"""
        import io
        from PIL import Image as PILImage
        
        if not images_bytes:
            return b""
            
        pil_images = []
        for img_bytes in images_bytes:
            try:
                img = PILImage.open(io.BytesIO(img_bytes)).convert("RGB")
                pil_images.append(img)
            except Exception as e:
                logger.error(f"Error opening image for PDF: {e}")
                
        if not pil_images:
            return b""
            
        out = io.BytesIO()
        if len(pil_images) == 1:
            pil_images[0].save(out, format="PDF", resolution=100.0)
        else:
            pil_images[0].save(out, format="PDF", resolution=100.0, save_all=True, append_images=pil_images[1:])
        
        return out.getvalue()
        
    def pdf_to_images(self, pdf_bytes: bytes) -> List[bytes]:
        """将 PDF 字节解析为图片列表（每页一张）"""
        try:
            import fitz # PyMuPDF
        except ImportError:
            raise ImportError("请先安装 PyMuPDF 库以支持解析 PDF：在终端运行 pip install PyMuPDF")
            
        images = []
        try:
            doc = fitz.open(stream=pdf_bytes, filetype="pdf")
            for page in doc:
                pix = page.get_pixmap(dpi=150)
                images.append(pix.tobytes("png"))
        except Exception as e:
            raise Exception(f"解析 PDF 失败: {e}")
            
        return images

    def _collect_pdf_sources_from_components(self, components: list) -> List[str]:
        """从组件列表中提取 PDF 来源（url/file），保持顺序并去重"""
        if not components:
            return []

        sources = []
        seen = set()

        for seg in components:
            seg_class = type(seg).__name__
            # 兼容 AstrBot 的 File/Document 等文件组件
            if seg_class in ["File", "Document", "Record"]:
                url = getattr(seg, "url", None)
                file = getattr(seg, "file", None)
                name = str(getattr(seg, "name", "") or "").lower()

                is_pdf = False
                if name.endswith(".pdf"):
                    is_pdf = True
                elif isinstance(url, str) and ".pdf" in url.lower():
                    is_pdf = True
                elif isinstance(file, str) and ".pdf" in file.lower():
                    is_pdf = True

                if not is_pdf:
                    continue

                source = None
                if url:
                    source = str(url).strip()
                elif file:
                    source = str(file).strip()

                if source and source not in seen:
                    seen.add(source)
                    sources.append(source)

        return sources

    async def extract_pdfs_from_event(self, event: AstrMessageEvent, context=None) -> List[bytes]:
        """从消息中提取 PDF 文件，支持当前消息、引用链和主动拉取被引用消息"""
        pdf_sources = []
        seen_sources = set()

        def add_sources(sources: List[str]):
            for src in sources:
                if src and src not in seen_sources:
                    seen_sources.add(src)
                    pdf_sources.append(src)

        # 1. 当前消息中的 PDF
        add_sources(self._collect_pdf_sources_from_components(list(event.message_obj.message)))

        # 2. Reply 中的 PDF（优先使用 chain；如 chain 为空则主动拉取被引用消息）
        for seg in event.message_obj.message:
            if not isinstance(seg, Reply):
                continue

            found_in_chain = False
            if seg.chain:
                chain_sources = self._collect_pdf_sources_from_components(list(seg.chain))
                if chain_sources:
                    found_in_chain = True
                    add_sources(chain_sources)

            if not found_in_chain and context and hasattr(seg, "id") and seg.id:
                try:
                    logger.debug(f"Reply chain empty/no-pdf, fetching message_id: {seg.id}")
                    components = await self._fetch_reply_components(context, seg.id)
                    add_sources(self._collect_pdf_sources_from_components(components))
                except Exception as e:
                    logger.warning(f"Failed to fetch reply PDF message {seg.id}: {e}")

        if not pdf_sources:
            return []

        tasks = [self.load_raw_bytes(src) for src in pdf_sources]
        results = await asyncio.gather(*tasks, return_exceptions=True)

        pdf_bytes = []
        for res in results:
            if isinstance(res, bytes):
                pdf_bytes.append(res)
            elif isinstance(res, Exception):
                logger.warning(f"PDF extraction error: {res}")

        return pdf_bytes

    @staticmethod
    def extract_plain_text_without_mentions(event: AstrMessageEvent) -> str:
        """Build command text from Plain components while excluding At labels.

        ``event.message_str`` is adapter-generated display text. On QQ it can
        expand an ``At`` component into a group card, group name, or numeric
        ID, which must not become part of an image prompt. Plain components are
        the authoritative user-authored text; a conservative text fallback is
        retained for adapters that do not provide a structured chain.
        """

        message_obj = getattr(event, "message_obj", None)
        chain = list(getattr(message_obj, "message", []) or [])
        plain_parts: List[str] = []
        mentioned_ids: List[str] = []
        mentioned_names: List[str] = []
        for component in chain:
            if isinstance(component, Plain):
                text = str(getattr(component, "text", "") or "")
                if text:
                    plain_parts.append(text)
            elif isinstance(component, At):
                user_id = str(
                    getattr(component, "qq", None)
                    or getattr(component, "user_id", None)
                    or ""
                ).strip()
                if user_id:
                    mentioned_ids.append(user_id)
                display_name = str(getattr(component, "name", "") or "").strip()
                if display_name:
                    mentioned_names.append(display_name)

        if plain_parts:
            # A separator is safer than concatenating two Plain components
            # that appeared on opposite sides of an At component.
            text = " ".join(part.strip() for part in plain_parts if part.strip())
        else:
            text = str(getattr(event, "message_str", "") or "")

        # Text-only adapters may expose CQ codes or literal @QQ tokens instead
        # of At components. Remove only definite mention syntax; ordinary
        # numbers in the user's prompt remain untouched.
        text = re.sub(r"\[CQ:at,[^\]]*?qq=\d+[^\]]*\]", " ", text, flags=re.IGNORECASE)
        text = re.sub(
            r"@[^\s@()（）]{1,80}[（(]\s*\d{1,20}\s*[)）]",
            " ",
            text,
        )
        for user_id in mentioned_ids:
            escaped = re.escape(user_id)
            text = re.sub(rf"@\s*{escaped}\b", " ", text)
            text = re.sub(rf"@[^\s@()（）]{{1,80}}[（(]\s*{escaped}\s*[)）]", " ", text)
        for display_name in mentioned_names:
            escaped_name = re.escape(display_name)
            # Some QQ adapters preserve an At component but also inject its
            # visible group card into an adjacent Plain component.  Remove
            # only the exact card captured by that At component.
            text = re.sub(
                rf"@\s*{escaped_name}(?:\s*[（(]\s*\d{{5,20}}\s*[)）])?(?=\s|$|[,，。:：;；!?！？])",
                " ",
                text,
            )
        text = re.sub(r"@\s*[0-9]{1,20}(?!\w)", " ", text)

        return re.sub(r"\s+", " ", text).strip()

    @staticmethod
    def extract_mentioned_user_ids(event: AstrMessageEvent, ignore_id: str = None,
                                   *, wake_bot_id: str = None,
                                   command_markers: Optional[List[str]] = None) -> List[str]:
        """Return mentioned account IDs in message order, excluding duplicates."""
        ignored = str(ignore_id or "").strip()
        wake_bot = str(wake_bot_id or "").strip()
        users: List[str] = []
        seen = set()
        before_command = True
        leading_bot_skipped = False

        def add(raw_user_id) -> None:
            nonlocal leading_bot_skipped
            user_id = str(raw_user_id or "").strip()
            if not re.fullmatch(r"[0-9]{1,20}", user_id) or int(user_id) == 0:
                return
            if before_command and user_id == wake_bot:
                leading_bot_skipped = True
                return
            if user_id == ignored or user_id in seen:
                return
            seen.add(user_id)
            users.append(user_id)

        message_obj = getattr(event, "message_obj", None)
        chain = list(getattr(message_obj, "message", []) or [])
        # OneBot adapters can drop an At component when group-card lookup
        # fails. The raw message still contains its exact account and order.
        raw = getattr(message_obj, "raw_message", None)
        raw_chain = raw.get("message") if isinstance(raw, dict) else getattr(raw, "message", None)
        if isinstance(raw_chain, list) and any(
            isinstance(item, dict) and item.get("type") == "at" for item in raw_chain
        ):
            chain = []
            for item in raw_chain:
                if not isinstance(item, dict) or not isinstance(item.get("data"), dict):
                    continue
                if item.get("type") == "at":
                    chain.append(At(qq=str(item["data"].get("qq", ""))))
                elif item.get("type") == "text":
                    chain.append(Plain(text=str(item["data"].get("text", ""))))

        token_pattern = re.compile(
            r"\[CQ:at,[^\]]*?qq=([0-9]{1,20})[^\]]*\]"
            r"|@[^\s@()（）]{1,80}[（(]\s*([0-9]{1,20})\s*[)）]"
            r"|@\s*([0-9]{1,20})(?!\w)",
            re.IGNORECASE,
        )

        def read_text(text: str) -> None:
            nonlocal before_command
            def has_command_text(fragment: str) -> bool:
                fragment = fragment.strip()
                if before_command:
                    for marker in command_markers or []:
                        if marker and fragment.startswith(marker):
                            fragment = fragment[len(marker):].strip()
                return bool(fragment)
            offset = 0
            for match in token_pattern.finditer(text):
                if has_command_text(text[offset:match.start()]):
                    before_command = False
                add(next(value for value in match.groups() if value is not None))
                offset = match.end()
            if has_command_text(text[offset:]):
                before_command = False

        for component in chain:
            if isinstance(component, At):
                add(getattr(component, "qq", None) or getattr(component, "user_id", None))
            elif isinstance(component, Plain):
                read_text(str(getattr(component, "text", "") or ""))

        # Preserve compatibility with adapters that expose extra mentions
        # only in message_str; do not re-add a leading bot wake mention.
        display_text = str(getattr(event, "message_str", "") or "")
        if not chain:
            read_text(display_text)
        else:
            before_command = False
            for match in token_pattern.finditer(display_text):
                user_id = next(value for value in match.groups() if value is not None)
                if leading_bot_skipped and user_id == wake_bot and user_id not in users:
                    continue
                add(user_id)
        return users

    async def extract_images_from_event(self, event: AstrMessageEvent, ignore_id: str = None, context=None,
                                        include_at_avatar: bool = True, *,
                                        avatar_user_ids: Optional[List[str]] = None,
                                        failed_avatar_ids: Optional[List[str]] = None) -> List[bytes]:
        """从消息事件中提取所有图片 - 并发加速"""
        tasks = []
        # Keep mention order stable: multi-person reference prompts rely on the
        # image order matching the order in which users were mentioned.
        at_users = (self.extract_mentioned_user_ids(event, ignore_id=ignore_id)
                    if avatar_user_ids is None else list(dict.fromkeys(avatar_user_ids)))

        # 1. 规范化 ignore_id，确保是字符串且去除空白
        if ignore_id:
            ignore_id = str(ignore_id).strip()

        logger.debug(f"extract_images_from_event: ignore_id={ignore_id}")

        # 2. 收集所有待下载/读取的任务
        for seg in event.message_obj.message:
            # 回复链
            if isinstance(seg, Reply):
                # 优先尝试使用 chain (AstrBot 可能会自动填充)
                found_in_chain = False
                if seg.chain:
                    for s_chain in seg.chain:
                        if isinstance(s_chain, Image):
                            found_in_chain = True
                            if s_chain.url:
                                tasks.append(self.load_bytes(s_chain.url))
                            elif s_chain.file:
                                tasks.append(self.load_bytes(s_chain.file))
                
                # 如果 chain 中没有图片，且有 context 和 message_id，尝试主动获取消息
                if not found_in_chain and context and hasattr(seg, "id") and seg.id:
                    try:
                        logger.debug(f"Reply chain empty/no-image, fetching message_id: {seg.id}")
                        components = await self._fetch_reply_components(context, seg.id)

                        for comp in components:
                            if isinstance(comp, Image):
                                if self._is_probably_valid_source(getattr(comp, "url", None)):
                                    tasks.append(self.load_bytes(comp.url))
                                elif self._is_probably_valid_source(getattr(comp, "file", None)):
                                    tasks.append(self.load_bytes(comp.file))
                    except Exception as e:
                        logger.warning(f"Failed to fetch reply message {seg.id}: {e}")

            # 当前消息图片
            elif isinstance(seg, Image):
                if self._is_probably_valid_source(getattr(seg, "url", None)):
                    tasks.append(self.load_bytes(seg.url))
                elif self._is_probably_valid_source(getattr(seg, "file", None)):
                    tasks.append(self.load_bytes(seg.file))
        # 3. 头像任务（按艾特顺序有序去重）
        avatar_start = len(tasks)
        if include_at_avatar and at_users:
            logger.debug(f"At users to fetch avatars: {at_users}")
            for uid in at_users:
                tasks.append(self.get_avatar(uid))

        # 4. 并发执行所有任务
        if not tasks: return []
        results = await asyncio.gather(*tasks, return_exceptions=True)

        # 5. 过滤有效结果
        img_bytes = []
        for index, res in enumerate(results):
            if isinstance(res, bytes) and res:
                img_bytes.append(res)
            else:
                if include_at_avatar and index >= avatar_start and failed_avatar_ids is not None:
                    failed_avatar_ids.append(at_users[index - avatar_start])
                if isinstance(res, Exception):
                    logger.warning(f"Image extraction error: {res}")

        return img_bytes

    def _create_table_sync(self, presets: List[Tuple[str, str]], data_mgr, font_path: str) -> bytes:
        """(同步) 绘制表格"""
        q_map = {
            "标准": (200, 250, 16),
            "高清": (300, 380, 24),
            "超清": (400, 500, 30)
        }
        cw, ch, fs = q_map.get(self.table_quality, q_map["高清"])
        cols = self.table_columns
        padding = 15 if self.table_quality == "高清" else 10

        rows = (len(presets) + cols - 1) // cols
        width = cols * cw + (cols + 1) * padding
        height = rows * ch + (rows + 1) * padding

        canvas = PILImage.new('RGB', (width, height), 'white')
        draw = ImageDraw.Draw(canvas)

        font = None
        # 尝试加载字体
        try:
            if font_path and Path(font_path).exists():
                font = ImageFont.truetype(font_path, fs)
        except Exception:
            pass

        if not font:
            logger.warning("Preset table font unavailable, falling back to Pillow default font. Chinese text may render incorrectly.")
        if not font: font = ImageFont.load_default()

        image_area_h = int(ch * 0.8)

        for i, (name, marker) in enumerate(presets):
            row, col = divmod(i, cols)
            x = padding + col * (cw + padding)
            y = padding + row * (ch + padding)

            # 绘制图片 (同步读取本地缓存文件)
            img_path = data_mgr.get_preset_image_path(name)
            if img_path:
                try:
                    with PILImage.open(img_path) as raw_img:
                        p_img = raw_img.convert('RGB')
                    p_img.thumbnail((cw - 2 * padding, image_area_h - 2 * padding), PILImage.Resampling.LANCZOS)
                    ix = x + (cw - p_img.width) // 2
                    iy = y + (image_area_h - p_img.height) // 2
                    canvas.paste(p_img, (ix, iy))
                except Exception:
                    pass

            draw.rectangle([x, y, x + cw, y + ch], outline='black', width=1)
            disp_name = f"{marker}{name}" if marker else name

            try:
                bbox = draw.textbbox((0, 0), disp_name, font=font)
                text_w = bbox[2] - bbox[0]
                text_h = bbox[3] - bbox[1]
            except Exception:
                text_w = len(disp_name) * (fs // 2)
                text_h = fs

            tx = x + (cw - text_w) // 2
            ty = y + image_area_h + (ch - image_area_h - text_h) // 2
            draw.text((tx, ty), disp_name, fill='black', font=font)

        out = io.BytesIO()
        canvas.save(out, format='PNG', optimize=True)
        return out.getvalue()

    async def create_preset_table(self, presets: List[Tuple[str, str]], data_mgr) -> bytes:
        """异步生成预览表格"""
        loop = asyncio.get_running_loop()
        custom_font_path = await self.get_cached_font_path(data_mgr.data_dir)
        if not custom_font_path:
            self.schedule_default_font_install(data_mgr.data_dir)

        return await loop.run_in_executor(
            None,
            self._create_table_sync,
            presets,
            data_mgr,
            custom_font_path
        )
