"""Private X11 screen and stdio bridge for one Linux app in WSL.

Opens AppImages directly. Installs .deb, .rpm and .snap packages with the distribution's own package manager
(the `prepare` mode runs as root), or extracts them privately when the distribution cannot install that format.
Tar archives are always extracted privately into the user's data folder.
"""
import base64
import bz2
import ctypes as c
import gzip
import hashlib
import io
import json
import lzma
import os
import platform
import re
import select
import shlex
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import zlib
from pathlib import Path, PurePosixPath

ARCHES = {'deb': {'x86_64': 'amd64', 'aarch64': 'arm64'}, 'rpm': {'x86_64': 'x86_64', 'aarch64': 'aarch64'}}
ELF_MACHINES = {'x86_64': 62, 'aarch64': 183}
FIELD_CODES = {'%f', '%F', '%u', '%U', '%d', '%D', '%n', '%N', '%i', '%c', '%k', '%v', '%m'}
ICON_SIZES = ('512x512', '256x256', 'scalable', '192x192', '128x128', '96x96', '64x64', '48x48', '32x32')
NOT_APPS = {'chrome-sandbox', 'chrome_crashpad_handler', 'crashpad_handler', 'uninstall', 'uninstaller', 'updater',
            'update', 'xdg-open', 'xdg-mime', 'xdg-settings', 'plugin_host', 'crash_reporter', 'minidump-upload'}
NAME_NOISE = {'build', 'linux', 'x64', 'x86', 'amd64', 'arm64', 'aarch64', 'x86_64', 'i386', 'i686', 'noarch',
              'portable', 'release', 'stable', 'setup', 'installer', 'tar', 'gz', 'xz', 'bz2', 'zst', 'tgz', 'txz'}


def say(kind, value=''):
    try:
        print(f'MAQUINA_APPIMAGE_{kind} {value}'.rstrip(), flush=True)
    except BrokenPipeError:
        pass


def bridge(path):
    with socket.socket(socket.AF_UNIX) as connection:
        connection.connect(str(path))

        def write_input():
            try:
                while block := os.read(0, 65536):
                    connection.sendall(block)
            except OSError:
                pass
            finally:
                try:
                    connection.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

        threading.Thread(target=write_input, daemon=True).start()
        while block := connection.recv(65536):
            sys.stdout.buffer.write(block)
            sys.stdout.buffer.flush()


def app_output(process, output):
    while block := process.stdout.read1(4096):
        output.extend(block)
        del output[:-4096]


def run(arguments, **options):
    return subprocess.run(arguments, capture_output=True, text=True, errors='replace', **options)


def output(arguments):
    result = run(arguments)
    if result.returncode != 0:
        raise RuntimeError((result.stderr or result.stdout).strip()[-1200:] or f'{arguments[0]} falló.')
    return result.stdout


def normal(text):
    return re.sub(r'[^a-z0-9]', '', text.lower())


def name_hint(filename):
    """The app's name in a package filename: `sublime-text_build-4200_amd64.deb` -> `sublimetext`."""
    stem = re.sub(r'\.(appimage|deb|rpm|snap|tar(\.(gz|xz|bz2|zst))?|tgz|txz|tbz2?|tzst)$', '', filename, flags=re.I)
    words = []
    for word in re.split(r'[_\-.\s]+', stem):
        if not word or word[0].isdigit() or word.lower() in NAME_NOISE or re.fullmatch(r'v\d.*', word, re.I):
            break
        words.append(word)
    return normal(''.join(words) or stem)


# ---------------------------------------------------------------------------------------------------------------
# Private X11 screen


class DisplayReadiness:
    def __init__(self, env):
        os.environ['XAUTHORITY'] = env['XAUTHORITY']
        lib = c.CDLL('libX11.so.6')
        pointer, word = c.c_void_p, c.c_ulong

        def bind(name, returns, *arguments):
            function = getattr(lib, name)
            function.restype, function.argtypes = returns, arguments
            return function

        # Xlib's default handler exits the process on any protocol error, such as BadWindow for a window that
        # closed between listing and moving it. That would end the whole session, so errors are ignored.
        handler_type = c.CFUNCTYPE(c.c_int, pointer, pointer)
        self.on_error = handler_type(lambda display, event: 0)
        bind('XSetErrorHandler', pointer, handler_type)(self.on_error)
        self.display = bind('XOpenDisplay', pointer, c.c_char_p)(env['DISPLAY'].encode())
        if not self.display:
            raise RuntimeError('No se pudo conectar con la pantalla privada de Linux.')
        self.close = bind('XCloseDisplay', c.c_int, pointer)
        self.root = bind('XDefaultRootWindow', word, pointer)(self.display)
        atom = bind('XInternAtom', word, pointer, c.c_char_p, c.c_int)
        self.wm = atom(self.display, b'_NET_SUPPORTING_WM_CHECK', 0)
        self.clients = atom(self.display, b'_NET_CLIENT_LIST', 0)
        self.property = bind('XGetWindowProperty', c.c_int, pointer, word, word, c.c_long, c.c_long,
                             c.c_int, word, c.POINTER(word), c.POINTER(c.c_int), c.POINTER(word),
                             c.POINTER(word), c.POINTER(pointer))
        self.free = bind('XFree', c.c_int, pointer)
        self.geometry = bind('XGetGeometry', c.c_int, pointer, word, c.POINTER(word), c.POINTER(c.c_int),
                             c.POINTER(c.c_int), c.POINTER(c.c_uint), c.POINTER(c.c_uint), c.POINTER(c.c_uint),
                             c.POINTER(c.c_uint))
        self.translate = bind('XTranslateCoordinates', c.c_int, pointer, word, word, c.c_int, c.c_int,
                              c.POINTER(c.c_int), c.POINTER(c.c_int), c.POINTER(word))
        self.move = bind('XMoveWindow', c.c_int, pointer, word, c.c_int, c.c_int)
        self.flush = bind('XFlush', c.c_int, pointer)

    def size(self, window):
        root, x, y = c.c_ulong(), c.c_int(), c.c_int()
        width, height, border, depth = c.c_uint(), c.c_uint(), c.c_uint(), c.c_uint()
        if not self.geometry(self.display, window, c.byref(root), c.byref(x), c.byref(y), c.byref(width),
                             c.byref(height), c.byref(border), c.byref(depth)):
            return None
        return width.value, height.value

    def keep_on_screen(self):
        """Centres windows that no longer fit after the canvas resized the screen (fixed-size dialogs, splash
        screens). Maximized windows follow the screen on their own."""
        screen = self.size(self.root)
        kind, fmt, count, remaining, value = c.c_ulong(), c.c_int(), c.c_ulong(), c.c_ulong(), c.c_void_p()
        if not screen or self.property(self.display, self.root, self.clients, 0, 64, 0, 0, c.byref(kind), c.byref(fmt),
                                       c.byref(count), c.byref(remaining), c.byref(value)) != 0 or not value:
            return
        try:
            windows = list(c.cast(value, c.POINTER(c.c_ulong))[:count.value]) if fmt.value == 32 else []
        finally:
            self.free(value)
        moved = False
        for window in windows:
            size = self.size(window)
            x, y, child = c.c_int(), c.c_int(), c.c_ulong()
            if not size or not self.translate(self.display, window, self.root, 0, 0, c.byref(x), c.byref(y),
                                              c.byref(child)):
                continue
            (width, height), (screen_width, screen_height) = size, screen
            place = max(0, (screen_width - width) // 2), max(0, (screen_height - height) // 2)
            outside = x.value < 0 or y.value < 0 or x.value + width > screen_width or y.value + height > screen_height
            # A window bigger than the screen stays at its corner instead of being moved again on every check.
            if outside and (x.value, y.value) != place:
                self.move(self.display, window, *place)
                moved = True
        if moved:
            self.flush(self.display)

    def has_property(self, atom):
        kind, fmt, count, remaining, value = c.c_ulong(), c.c_int(), c.c_ulong(), c.c_ulong(), c.c_void_p()
        status = self.property(self.display, self.root, atom, 0, 1, 0, 0, c.byref(kind), c.byref(fmt),
                               c.byref(count), c.byref(remaining), c.byref(value))
        if value:
            self.free(value)
        return status == 0 and count.value > 0


# ---------------------------------------------------------------------------------------------------------------
# Icons


def image_data(root, candidate):
    try:
        path = candidate.resolve(strict=True)
        if not path.is_relative_to(root) or not path.is_file():
            return None
        with path.open('rb') as image:
            data = image.read(393217)
        if len(data) > 393216:
            return None
        if data.startswith(b'\x89PNG\r\n\x1a\n'):
            media_type = 'image/png'
        elif b'<svg' in data[:4096]:
            media_type = 'image/svg+xml'
        else:
            return None
        return f'data:{media_type};base64,{base64.b64encode(data).decode()}'
    except (OSError, RuntimeError, ValueError):
        return None


def icon_size(path):
    match = re.search(r'(\d+)x\d+', str(path))
    return 4096 if 'scalable' in str(path) else int(match.group(1)) if match else 0


def named_icon(root, name, search_tree=False):
    """Data URL for a desktop entry's Icon= value, looked up inside `root` (`/` for installed packages)."""
    if not name:
        return None
    try:
        root = root.resolve(strict=True)
        if name.startswith('/'):
            found = Path(name) if root == Path('/') else inside(root, name)
            return image_data(root, found) if found else None
        if '/' in name:
            return image_data(root, root / name)
        names = [name] if Path(name).suffix.lower() in ('.png', '.svg') else [name + '.png', name + '.svg']
        candidates = [root / entry for entry in names]
        for base in ('usr/share/icons/hicolor', 'usr/local/share/icons/hicolor', 'usr/share/icons/Yaru'):
            for size in ICON_SIZES:
                candidates.extend(root / base / size / 'apps' / entry for entry in names)
        candidates.extend(root / 'usr/share/pixmaps' / entry for entry in names)
        for candidate in candidates:
            if icon := image_data(root, candidate):
                return icon
        if search_tree:
            found = []
            for directory, folders, files in os.walk(root):
                folders[:] = [folder for folder in folders if not folder.startswith('.')][:200]
                found.extend(Path(directory) / file for file in files if file in names)
                if len(found) > 40:
                    break
            for candidate in sorted(found, key=icon_size, reverse=True):
                if icon := image_data(root, candidate):
                    return icon
    except (OSError, RuntimeError, ValueError):
        pass
    return None


def mounted_app_dirs(pid):
    pending = [pid]
    for _ in range(32):
        if not pending:
            return
        current = pending.pop()
        directory = Path('/proc') / str(current)
        try:
            environment = (directory / 'environ').read_bytes()
            for field in environment.split(b'\0'):
                if field.startswith(b'APPDIR='):
                    yield Path(os.fsdecode(field.removeprefix(b'APPDIR=')))
                    break
            pending.extend(int(child) for child in (directory / 'task' / str(current) / 'children').read_text().split())
        except (OSError, ValueError):
            pass
        try:
            executable = (directory / 'exe').resolve(strict=True)
            # Older runtimes do not consistently export APPDIR to the final executable.
            for parent in executable.parents:
                if (parent / 'AppRun').is_file():
                    yield parent
                    break
        except OSError:
            pass


def find_appimage_icon(root):
    try:
        root = root.resolve(strict=True)
        icon = image_data(root, root / '.DirIcon')
        if icon:
            return icon
        for desktop in root.glob('*.desktop'):
            if not desktop.resolve().is_relative_to(root):
                continue
            entry = desktop_entry(desktop, launchable=False)
            if entry and (icon := named_icon(root, entry.get('Icon', '').lstrip('/'))):
                return icon
    except (OSError, RuntimeError, ValueError):
        pass
    return None


def report_icon(app, target):
    if target.icon is not None:
        say('ICON', target.icon) if target.icon else say('NO_ICON')
        return
    deadline = time.monotonic() + 3
    while app.poll() is None and time.monotonic() < deadline:
        for directory in mounted_app_dirs(app.pid):
            if icon := find_appimage_icon(directory):
                say('ICON', icon)
                return
        time.sleep(0.05)
    say('NO_ICON')


# ---------------------------------------------------------------------------------------------------------------
# Desktop entries


def desktop_entry(path, launchable=True):
    try:
        with path.open(encoding='utf-8', errors='replace') as file:
            text = file.read(65536)
    except OSError:
        return None
    entry, section = {}, None
    for line in text.splitlines():
        line = line.strip()
        if line.startswith('['):
            section = line
        elif section == '[Desktop Entry]' and '=' in line and not line.startswith('#'):
            key, value = line.split('=', 1)
            entry.setdefault(key.strip(), value.strip())
    if launchable and (entry.get('Type', 'Application') != 'Application' or not entry.get('Exec')
                       or entry.get('NoDisplay', '').lower() == 'true' or entry.get('Hidden', '').lower() == 'true'
                       or entry.get('Terminal', '').lower() == 'true'):
        return None
    entry['path'] = path
    return entry


def exec_argv(entry):
    try:
        words = shlex.split(entry['Exec'].replace('\\s', ' '))
    except ValueError:
        return None
    return [word.replace('%%', '%') for word in words if word not in FIELD_CODES] or None


def choose_entry(paths, hint):
    entries = [entry for path in paths if (entry := desktop_entry(path)) and exec_argv(entry)]
    if not entries:
        return None

    def score(entry):
        stem, name = normal(entry['path'].stem), normal(entry.get('Name', ''))
        matches = bool(hint) and (hint in stem or stem in hint or hint in name)
        return matches, 'Categories' in entry, -len(stem)

    return max(entries, key=score)


# ---------------------------------------------------------------------------------------------------------------
# Files inside a private extraction


def inside(root, path):
    """`path` as the package sees it (absolute), followed inside `root`, including absolute symlinks."""
    current, parts, hops = root, list(PurePosixPath(path).parts[1:]), 0
    while parts:
        part = parts.pop(0)
        if part in ('', '.'):
            continue
        if part == '..':
            current = current.parent if current != root else root
            continue
        candidate = current / part
        if candidate.is_symlink():
            hops += 1
            if hops > 40:
                return None
            target = os.readlink(candidate)
            if target.startswith('/'):
                current, parts = root, list(PurePosixPath(target).parts[1:]) + parts
            else:
                parts = list(PurePosixPath(target).parts) + parts
            continue
        current = candidate
    return current if current != root and current.exists() else None


def is_program(path):
    try:
        if not path.is_file() or not os.access(path, os.X_OK):
            return None
        with path.open('rb') as file:
            head = file.read(20)
    except OSError:
        return None
    if head.startswith(b'\x7fELF'):
        return 'elf'
    return 'script' if head.startswith(b'#!') else None


def walk(root, depth):
    base = len(root.parts)
    for directory, folders, files in os.walk(root):
        level = len(Path(directory).parts) - base
        folders[:] = [] if level >= depth else sorted(folder for folder in folders if not folder.startswith('.'))
        for file in sorted(files):
            yield Path(directory) / file, level


def locate(root, word, near=()):
    if word.startswith('/'):
        found = inside(root, word)
        if found and is_program(found):
            return found
        word = PurePosixPath(word).name
    elif '/' in word:
        for directory in near:
            if is_program(directory / word):
                return directory / word
        return None
    for directory in ('/usr/bin', '/bin', '/usr/games', '/usr/local/bin', '/usr/sbin', '/opt/' + word):
        found = inside(root, f'{directory}/{word}')
        if found and is_program(found):
            return found
    for directory in near:
        if is_program(directory / word):
            return directory / word
    named = [(level, path) for path, level in walk(root, 5) if path.name == word and is_program(path)]
    return min(named)[1] if named else None


def guess_program(root, hint):
    best, best_score = None, None
    for path, level in walk(root, 4):
        lower = path.name.lower()
        if lower in NOT_APPS or lower.endswith(('.so', '.py', '.pl', '.desktop')) or '.so.' in lower:
            continue
        kind = is_program(path)
        if not kind:
            continue
        name = normal(path.stem)
        matches = bool(hint and name) and (hint in name or name in hint)
        score = (matches, kind == 'elf', not lower.endswith('.sh'), -level, path.stat().st_size)
        if best_score is None or score > best_score:
            best, best_score = path, score
    return best


def check_elf(path):
    with path.open('rb') as file:
        head = file.read(20)
    if head.startswith(b'\x7fELF') and len(head) == 20:
        machine = struct.unpack('<H', head[18:20])[0]
        expected = ELF_MACHINES.get(platform.machine())
        if expected and machine != expected:
            raise RuntimeError(f'La aplicación no es para la arquitectura de la distribución ({platform.machine()}).')


class MissingLibraries(RuntimeError):
    def __init__(self, names):
        self.names = sorted(set(names))
        super().__init__('A la distribución le faltan bibliotecas para esta aplicación: ' + ', '.join(self.names[:10]))


def missing_libraries(program, env):
    if not program or is_program(program) != 'elf':
        return []
    try:
        listing = run(['ldd', str(program)], env=env, timeout=30).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    return sorted({line.split('=>')[0].strip() for line in listing.splitlines() if 'not found' in line})


def library_packages(soname):
    """Debian package names that usually ship a shared library: libasound.so.2 -> libasound2, libasound2t64…"""
    match = re.match(r'^(lib[A-Za-z0-9_.+-]*?)\.so(?:\.(\d+))?', soname)
    if not match:
        return []
    base, version = match.group(1).lower().replace('_', '-'), match.group(2)
    names = []
    for stem in dict.fromkeys((base, base[:3] + base[3:].replace('-', ''))):
        name = stem if not version else f'{stem}-{version}' if stem[-1].isdigit() else stem + version
        names += [name + 't64', name]
    return [name for name in dict.fromkeys(names) if re.fullmatch(r'[a-z0-9][a-z0-9.+-]+', name)]


def install_libraries(names):
    """Installs the distribution packages that provide the missing shared libraries (apt, dnf, yum or zypper)."""
    if not shutil.which('apt-get') and (manager := rpm_manager()):
        # RPM distributions publish each library as a capability: `libasound.so.2()(64bit)`.
        suffix = '()(64bit)' if platform.machine() in ('x86_64', 'aarch64') else ''
        wanted = [name + suffix for name in names if re.fullmatch(r'lib[A-Za-z0-9_.+-]+\.so[0-9.]*', name)]
        if len(wanted) != len(names):
            raise MissingLibraries(names)
        command = (['zypper', '--non-interactive', 'install', *wanted] if manager == 'zypper'
                   else [manager, '-y', 'install', *wanted])
        try:
            install(command, ', '.join(names))
        except RuntimeError:
            raise MissingLibraries(names)
        return
    if not shutil.which('apt-get'):
        raise MissingLibraries(names)
    environment = dict(os.environ, DEBIAN_FRONTEND='noninteractive')

    def available(name):
        # Purely virtual names (libasound2 on 64-bit time distributions) have no record of their own.
        result = run(['apt-cache', 'show', '--no-all-versions', name])
        return result.returncode == 0 and bool(result.stdout.strip())

    def resolve():
        found, unknown = [], []
        for soname in names:
            package = next((name for name in library_packages(soname) if available(name)), None)
            if package:
                found.append(package)
            else:
                unknown.append(soname)
        return found, unknown

    packages, unknown = resolve()
    if unknown:
        say('STATUS', 'Actualizando la lista de paquetes…')
        run(['apt-get', 'update'], env=environment)
        packages, unknown = resolve()
    if unknown:
        raise MissingLibraries(unknown)
    install(['apt-get', '-y', '-o', 'APT::Status-Fd=1', '-o', 'DPkg::Lock::Timeout=120', 'install', *packages],
            ', '.join(dict.fromkeys(packages)), environment, ['apt-get', 'update'])


# ---------------------------------------------------------------------------------------------------------------
# Archive formats


class Window(io.RawIOBase):
    """A byte range of a file, read as a stream."""

    def __init__(self, file, start, size):
        file.seek(start)
        self.file, self.left = file, size

    def readable(self):
        return True

    def readinto(self, buffer):
        if self.left <= 0:
            return 0
        count = self.file.readinto(memoryview(buffer)[:min(len(buffer), self.left)]) or 0
        self.left -= count
        return count


def decompressed(stream):
    stream = stream if isinstance(stream, io.BufferedReader) else io.BufferedReader(stream, 1 << 16)
    magic = stream.peek(6)[:6]
    if magic.startswith(b'\x1f\x8b'):
        return gzip.GzipFile(fileobj=stream)
    if magic.startswith(b'\xfd7zXZ') or magic.startswith(b'\x5d\x00\x00'):
        return lzma.LZMAFile(stream)
    if magic.startswith(b'BZh'):
        return bz2.BZ2File(stream)
    if magic.startswith(b'\x28\xb5\x2f\xfd'):
        try:
            from compression import zstd
        except ImportError:
            raise RuntimeError('Este paquete usa compresión zstd, que la versión de Python de la distribución no admite.')
        return zstd.ZstdFile(stream)
    return stream


def safe_member(member, destination):
    if hasattr(tarfile, 'tar_filter'):
        member = tarfile.tar_filter(member, destination)
    elif member.name.startswith('/') or '..' in PurePosixPath(member.name).parts:
        return None
    if member is None or member.ischr() or member.isblk() or member.isfifo():
        return None
    return member


def extract_tar(stream, root):
    with tarfile.open(fileobj=decompressed(stream), mode='r|') as archive:
        if hasattr(tarfile, 'tar_filter'):
            archive.extractall(root, filter=safe_member)
        else:
            for member in archive:
                if safe_member(member, str(root)):
                    archive.extract(member, root)


def extract_deb(source, root):
    with source.open('rb') as file:
        if file.read(8) != b'!<arch>\n':
            raise RuntimeError('El archivo no es un paquete .deb válido.')
        while header := file.read(60):
            if len(header) < 60:
                break
            name = header[:16].decode('ascii', 'replace').strip().rstrip('/')
            size = int(header[48:58].decode('ascii').strip() or 0)
            start = file.tell()
            if name.startswith('data.tar'):
                extract_tar(Window(file, start, size), root)
                return
            file.seek(start + size + size % 2)
    raise RuntimeError('El paquete .deb no contiene archivos.')


def read_exact(stream, count):
    data = stream.read(count)
    if len(data) != count:
        raise RuntimeError('El paquete está incompleto o dañado.')
    return data


def rpm_header(stream):
    head = read_exact(stream, 16)
    if head[:4] != b'\x8e\xad\xe8\x01':
        raise RuntimeError('El archivo no es un paquete .rpm válido.')
    count, size = struct.unpack('>II', head[8:16])
    index, data = read_exact(stream, 16 * count), read_exact(stream, size)
    tags = {}
    for position in range(count):
        tag, kind, offset, _ = struct.unpack('>4I', index[16 * position:16 * position + 16])
        if kind in (6, 8, 9) and offset < size:
            tags[tag] = data[offset:data.find(b'\0', offset)].decode('utf-8', 'replace')
    return tags, 16 + 16 * count + size


def rpm_info(stream):
    if read_exact(stream, 96)[:4] != b'\xed\xab\xee\xdb':
        raise RuntimeError('El archivo no es un paquete .rpm válido.')
    _, length = rpm_header(stream)
    read_exact(stream, -length % 8)
    tags, _ = rpm_header(stream)
    return {'name': tags.get(1000, ''), 'arch': tags.get(1022, ''), 'format': tags.get(1124, 'cpio')}


def write_inside(root, name):
    """Where an archive member goes, or None when it would land outside `root` (also through symlinks)."""
    relative = PurePosixPath(name[2:] if name.startswith('./') else name.lstrip('/'))
    if not relative.parts or relative.parts == ('.',) or '..' in relative.parts:
        return None
    real_root = os.path.realpath(root)
    current = root
    for part in relative.parts[:-1]:
        current = current / part
        if current.is_symlink():
            real = os.path.realpath(current)
            if real != real_root and not real.startswith(real_root + os.sep):
                return None
        if not current.exists():
            current.mkdir()
    destination = current / relative.parts[-1]
    if destination.is_symlink() or destination.is_file():
        destination.unlink()
    return destination


def extract_cpio(stream, root):
    links = {}
    while True:
        header = read_exact(stream, 110)
        if header[:6] not in (b'070701', b'070702'):
            raise RuntimeError('El contenido del paquete .rpm no está en un formato compatible.')
        fields = [int(header[6 + 8 * position:14 + 8 * position], 16) for position in range(13)]
        inode, mode, nlink, size, name_size = fields[0], fields[1], fields[4], fields[6], fields[11]
        name = read_exact(stream, name_size)[:-1].decode('utf-8', 'surrogateescape')
        read_exact(stream, -(110 + name_size) % 4)
        if name == 'TRAILER!!!':
            return
        kind = stat.S_IFMT(mode)
        destination = write_inside(root, name)
        if kind == stat.S_IFDIR:
            if destination:
                destination.mkdir(exist_ok=True)
                destination.chmod((mode & 0o755) | 0o700)
        elif kind == stat.S_IFLNK:
            target = read_exact(stream, size).decode('utf-8', 'surrogateescape')
            if destination:
                os.symlink(target, destination)
        elif kind == stat.S_IFREG:
            if nlink > 1 and size == 0:
                links.setdefault(inode, []).append(destination)
            else:
                remaining = size
                with (destination.open('wb') if destination else open(os.devnull, 'wb')) as file:
                    while remaining:
                        block = read_exact(stream, min(remaining, 1 << 20))
                        file.write(block)
                        remaining -= len(block)
                if destination:
                    destination.chmod((mode & 0o755) | 0o600)
                    for other in links.pop(inode, []):
                        if other:
                            os.link(destination, other)
        else:
            read_exact(stream, size)
        read_exact(stream, -size % 4)


def extract_rpm(source, root):
    with source.open('rb') as stream:
        info = rpm_info(stream)
        check_package_arch(info['arch'], 'rpm')
        if info['format'] not in ('cpio', ''):
            raise RuntimeError('El contenido del paquete .rpm no está en un formato compatible.')
        extract_cpio(decompressed(stream), root)


def remove_tree(path):
    if path.is_symlink() or path.is_file():
        path.unlink()
        return
    if not path.exists():
        return
    for directory, folders, _ in os.walk(path):
        for folder in folders:
            target = Path(directory) / folder
            if not target.is_symlink():
                target.chmod(0o700)
    shutil.rmtree(path, ignore_errors=True)


def cache_dir():
    key = hashlib.sha256(os.environ['MAQUINA_APPIMAGE_PATH'].replace('\\', '/').lower().encode()).hexdigest()[:16]
    data = Path(os.environ.get('XDG_DATA_HOME') or Path.home() / '.local/share')
    return data / 'maquina' / 'linux-apps' / key


def extracted(source, kind):
    target = cache_dir()
    info = source.stat()
    stamp = f'{kind}:{info.st_size}:{info.st_mtime_ns}'
    try:
        if (target / 'stamp').read_text() == stamp and (target / 'files').is_dir():
            return target / 'files'
    except OSError:
        pass
    say('STATUS', 'Descomprimiendo la aplicación…')
    target.parent.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix='.extract-', dir=target.parent))
    try:
        (work / 'files').mkdir()
        if kind == 'deb':
            extract_deb(source, work / 'files')
        elif kind == 'rpm':
            extract_rpm(source, work / 'files')
        else:
            with source.open('rb') as file:
                extract_tar(file, work / 'files')
        (work / 'stamp').write_text(stamp)
        remove_tree(target)
        work.rename(target)
    except (tarfile.TarError, EOFError, lzma.LZMAError, zlib.error, ValueError) as error:
        raise RuntimeError(f'No se pudo descomprimir la aplicación: {error}')
    finally:
        remove_tree(work)
    return target / 'files'


# ---------------------------------------------------------------------------------------------------------------
# Package managers (prepare and uninstall run as root)


def check_package_arch(arch, kind):
    native = ARCHES[kind].get(platform.machine(), platform.machine())
    allowed = {native, 'all', 'any', 'noarch', ''}
    if kind == 'deb' and shutil.which('dpkg'):
        allowed.update(run(['dpkg', '--print-foreign-architectures']).stdout.split())
    if arch not in allowed:
        raise RuntimeError(f'El paquete es para {arch} y la distribución usa {native}.')


def rpm_manager():
    if shutil.which('rpm'):
        return next((manager for manager in ('dnf5', 'dnf', 'zypper', 'yum') if shutil.which(manager)), None)
    return None


def deb_identity(source):
    package, version, arch = output(['dpkg-deb', '--show', '--showformat=${Package}\t${Version}\t${Architecture}',
                                     str(source)]).split('\t')
    return package, version, arch


def snap_identity(source):
    meta = output(['unsquashfs', '-cat', str(source), 'meta/snap.yaml'])
    fields = dict(re.findall(r'^(name|version|confinement):\s*[\'"]?([^\'"\n#]*?)[\'"]?\s*$', meta, re.M))
    if not fields.get('name'):
        raise RuntimeError('El paquete .snap no tiene nombre.')
    return fields['name'], fields.get('version', ''), fields.get('confinement', 'strict')


def private_copy(source, suffix):
    directory = Path(tempfile.mkdtemp(prefix='maquina-package-'))
    directory.chmod(0o755)
    copy = directory / ('package' + suffix)
    shutil.copyfile(source, copy)
    copy.chmod(0o644)
    return directory, copy


def install(command, name, environment=None, retry=None):
    """Runs an installer, reporting apt's progress when it offers it; `retry` refreshes indexes once on failure."""
    for attempt in range(2):
        say('STATUS', f'Instalando {name}…')
        process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                   text=True, errors='replace', env=environment)
        tail = []
        for line in process.stdout:
            if line.startswith(('pmstatus:', 'dlstatus:')):
                parts = line.split(':', 3)
                try:
                    percent = int(float(parts[2]))
                    step = 'Descargando' if line.startswith('dl') else 'Instalando'
                    say('STATUS', f'{step} {name}… {percent} %')
                except (IndexError, ValueError):
                    pass
                continue
            tail.append(line.rstrip())
            del tail[:-40]
        if process.wait() == 0:
            return
        if attempt or not retry:
            errors = [line for line in tail if line.startswith(('E:', 'Error', 'error:', ' ')) or 'depend' in line.lower()]
            raise RuntimeError(f'No se pudo instalar {name}: ' + '\n'.join(errors[-12:] or tail[-12:]))
        say('STATUS', 'Actualizando la lista de paquetes…')
        run(retry, env=environment)


def prepare(source, kind):
    if kind == 'deb':
        if not shutil.which('dpkg-deb') or not shutil.which('apt-get'):
            return {'mode': 'extract'}
        package, version, arch = deb_identity(source)
        check_package_arch(arch, 'deb')
        current = run(['dpkg-query', '-W', '-f=${db:Status-Status}\t${Version}', package]).stdout
        if current != f'installed\t{version}':
            directory, copy = private_copy(source, '.deb')
            environment = dict(os.environ, DEBIAN_FRONTEND='noninteractive')
            apt = ['apt-get', '-y', '-o', 'APT::Status-Fd=1', '-o', 'DPkg::Lock::Timeout=120',
                   '-o', 'Dpkg::Options::=--force-confdef', '-o', 'Dpkg::Options::=--force-confold']
            try:
                install(apt + ['install', '--allow-downgrades', str(copy)], package, environment, ['apt-get', 'update'])
            finally:
                shutil.rmtree(directory, ignore_errors=True)
        return {'mode': 'installed', 'manager': 'dpkg', 'package': package}
    if kind == 'rpm':
        manager = rpm_manager()
        if not manager:
            return {'mode': 'extract'}
        package, version, arch = output(['rpm', '-qp', '--nosignature', '--qf', '%{NAME}\t%{VERSION}-%{RELEASE}\t%{ARCH}',
                                         str(source)]).split('\t')
        check_package_arch(arch, 'rpm')
        current = run(['rpm', '-q', '--qf', '%{VERSION}-%{RELEASE}', package])
        if current.returncode != 0 or current.stdout != version:
            directory, copy = private_copy(source, '.rpm')
            commands = {'zypper': ['zypper', '--non-interactive', 'install', '--allow-unsigned-rpm', str(copy)]}
            refresh = {'zypper': ['zypper', '--non-interactive', 'refresh']}
            try:
                install(commands.get(manager, [manager, '-y', 'install', str(copy)]), package, None,
                        refresh.get(manager, [manager, '-y', 'makecache']))
            finally:
                shutil.rmtree(directory, ignore_errors=True)
        return {'mode': 'installed', 'manager': 'rpm', 'package': package}
    if kind == 'snap':
        if not shutil.which('snap') or not shutil.which('unsquashfs'):
            raise RuntimeError('Para abrir paquetes .snap, la distribución necesita snapd y squashfs-tools.')
        package, version, confinement = snap_identity(source)
        listed = run(['snap', 'list', package]).stdout.splitlines()
        current = listed[1].split()[1] if len(listed) > 1 and len(listed[1].split()) > 1 else None
        if current != version:
            directory, copy = private_copy(source, '.snap')
            flags = {'classic': ['--classic'], 'devmode': ['--devmode']}.get(confinement, [])
            try:
                install(['snap', 'install', '--dangerous', *flags, str(copy)], package)
            finally:
                shutil.rmtree(directory, ignore_errors=True)
        return {'mode': 'installed', 'manager': 'snap', 'package': package}
    return {'mode': 'extract'}


def uninstall(source, kind):
    removed = None
    if kind == 'deb' and shutil.which('apt-get') and shutil.which('dpkg-deb'):
        package = deb_identity(source)[0]
        if run(['dpkg-query', '-W', '-f=${db:Status-Status}', package]).stdout == 'installed':
            say('STATUS', f'Desinstalando {package}…')
            result = run(['apt-get', '-y', '-o', 'DPkg::Lock::Timeout=120', 'remove', package],
                         env=dict(os.environ, DEBIAN_FRONTEND='noninteractive'))
            if result.returncode != 0:
                raise RuntimeError(f'No se pudo desinstalar {package}: ' + result.stdout.strip()[-1200:])
            removed = package
    elif kind == 'rpm' and (manager := rpm_manager()):
        package = output(['rpm', '-qp', '--nosignature', '--qf', '%{NAME}', str(source)])
        if run(['rpm', '-q', package]).returncode == 0:
            say('STATUS', f'Desinstalando {package}…')
            output(['zypper', '--non-interactive', 'remove', package] if manager == 'zypper'
                   else [manager, '-y', 'remove', package])
            removed = package
    elif kind == 'snap' and shutil.which('snap') and shutil.which('unsquashfs'):
        package = snap_identity(source)[0]
        if run(['snap', 'list', package]).returncode == 0:
            say('STATUS', f'Desinstalando {package}…')
            output(['snap', 'remove', package])
            removed = package
    if removed:
        say('REMOVED', removed)


# ---------------------------------------------------------------------------------------------------------------
# What to run


class Target:
    def __init__(self, attempts, cwd, env=None, icon=None, name=None):
        self.attempts, self.cwd, self.env, self.icon, self.name = attempts, cwd, env or {}, icon, name


def installed_desktops(manager, package):
    if manager == 'snap':
        return sorted(Path('/var/lib/snapd/desktop/applications').glob(f'{package}_*.desktop'))
    files = run(['dpkg-query', '-L', package] if manager == 'dpkg' else ['rpm', '-ql', package]).stdout.splitlines()
    return [Path(file) for file in files if file.endswith('.desktop') and '/applications/' in file]


def installed_target(prepared, source):
    package = prepared['package']
    entry = choose_entry(installed_desktops(prepared['manager'], package), normal(package))
    if not entry:
        raise RuntimeError(f'Se instaló {package}, pero no tiene una aplicación con ventana que abrir.')
    argv = exec_argv(entry)
    icon = named_icon(Path('/'), entry.get('Icon', '')) or ''
    return Target([argv], Path.home(), icon=icon, name=entry.get('Name') or package)


def extracted_target(source, kind):
    root = extracted(source, kind).resolve()
    hint = name_hint(source.name)
    desktops = [path for path, _ in walk(root, 5) if path.suffix == '.desktop']
    entry = choose_entry(desktops, hint)
    program, arguments, name, icon = None, [], None, ''
    variables = {}
    if entry:
        argv = exec_argv(entry)
        if argv and argv[0] in ('env', '/usr/bin/env'):
            argv = argv[1:]
            while argv and (argv[0].startswith('-') or re.match(r'^[A-Za-z_][A-Za-z0-9_]*=', argv[0])):
                if not argv[0].startswith('-'):
                    key, value = argv[0].split('=', 1)
                    variables[key] = value
                argv = argv[1:]
        if argv:
            program = locate(root, argv[0], (entry['path'].parent,))
            arguments = argv[1:]
        name = entry.get('Name')
        icon = named_icon(root, entry.get('Icon', ''), search_tree=True) or ''
    if not program:
        program, arguments = guess_program(root, hint), []
    if not program:
        raise RuntimeError('No se encontró ninguna aplicación de Linux para abrir en este archivo.')
    check_elf(program)
    libraries = [str(path) for path in (root / 'usr/lib64', root / 'usr/lib', root / 'lib64', root / 'lib',
                                         root / 'usr/lib/x86_64-linux-gnu', root / 'usr/lib/aarch64-linux-gnu')
                 if path.is_dir()]
    env = {**variables, 'PATH': ':'.join(str(path) for path in (root / 'usr/bin', root / 'bin') if path.is_dir())}
    if libraries:
        env['LD_LIBRARY_PATH'] = ':'.join(libraries + [os.environ.get('LD_LIBRARY_PATH', '')]).rstrip(':')
    if (root / 'usr/share').is_dir():
        env['XDG_DATA_DIRS'] = f"{root / 'usr/share'}:{os.environ.get('XDG_DATA_DIRS') or '/usr/local/share:/usr/share'}"
    sandbox = program.parent / 'chrome-sandbox'
    if sandbox.exists() and not (sandbox.stat().st_mode & stat.S_ISUID and sandbox.stat().st_uid == 0):
        # Chromium-based apps need a setuid helper that a private extraction cannot have.
        arguments = [*arguments, '--no-sandbox']
    return Target([[str(program), *arguments]], program.parent, env, icon, name or program.name)


def resolve_target(source, kind):
    if kind == 'appimage':
        machine = os.environ['MAQUINA_APPIMAGE_ARCH']
        if platform.machine() != machine:
            raise RuntimeError(f'El AppImage es para {machine} y la distribución usa {platform.machine()}.')
        return Target([[str(source)], [str(source), '--appimage-extract-and-run']], source.parent)
    prepared = json.loads(os.environ.get('MAQUINA_APPIMAGE_PREPARED') or '{"mode": "extract"}')
    if prepared.get('mode') == 'installed':
        return installed_target(prepared, source)
    if kind == 'snap':
        raise RuntimeError('Para abrir paquetes .snap, la distribución necesita snapd.')
    return extracted_target(source, kind)


# ---------------------------------------------------------------------------------------------------------------
# Launch


def stop(process):
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except OSError:
        process.terminate()


def kill(process):
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except OSError:
        process.kill()


def windows_source():
    source = Path(subprocess.check_output(['wslpath', '-u', os.environ['MAQUINA_APPIMAGE_PATH']], text=True).rstrip('\n'))
    if not source.is_file() or not os.access(source, os.R_OK):
        raise RuntimeError('La distribución no pudo leer el archivo desde Windows.')
    return source


def launch(directory):
    kind = os.environ.get('MAQUINA_APPIMAGE_KIND', 'appimage')
    # Debian and Ubuntu name TigerVNC's X server Xtigervnc; Fedora, openSUSE and Arch ship it as Xvnc.
    server_bin = shutil.which('Xtigervnc') or shutil.which('Xvnc')
    wm_bin = shutil.which('openbox')
    if not server_bin or not wm_bin:
        raise RuntimeError('Para abrir aplicaciones de Linux en el lienzo, instala TigerVNC (tigervnc-standalone-server '
                           'o tigervnc-server-minimal) y openbox en la distribución WSL.')
    source = windows_source()

    directory.mkdir(mode=0o700)
    processes, groups = [], []
    screen = None
    try:
        if kind == 'appimage' and not os.access(source, os.X_OK):
            copy = directory / source.name
            shutil.copyfile(source, copy)
            copy.chmod(0o700)
            source = copy
        target = resolve_target(source, kind)
        if target.name:
            say('NAME', ' '.join(target.name.split())[:120])
        if kind != 'appimage':
            library_env = dict(os.environ, **{key: value for key, value in target.env.items() if key != 'PATH'})
            program = target.attempts[0][0]
            program = program if '/' in program else shutil.which(program, path=':'.join(
                filter(None, [target.env.get('PATH'), os.environ.get('PATH'), '/usr/bin:/bin:/snap/bin'])))
            if missing := missing_libraries(program and Path(program), library_env):
                raise MissingLibraries(missing)

        # FamilyWild with a private MIT cookie. The display number is chosen by the X server.
        authority = directory / 'Xauthority'
        fields = (b'', b'', b'MIT-MAGIC-COOKIE-1', os.urandom(16))
        authority.write_bytes(struct.pack('!H', 65535) + b''.join(struct.pack('!H', len(field)) + field for field in fields))
        authority.chmod(0o600)
        display_number = 100 + int(os.environ['MAQUINA_APPIMAGE_SESSION'][:6], 16) % 900
        read_fd, write_fd = os.pipe()
        with os.fdopen(read_fd, 'rb') as display_pipe, os.fdopen(write_fd, 'wb'):
            with (directory / 'server.log').open('wb') as server_log:
                server = subprocess.Popen([
                    server_bin, f':{display_number}', '-displayfd', str(write_fd), '-geometry', '1024x720', '-depth', '24',
                    # Use the local abstract X11 socket. WSLg owns the on-disk /tmp/.X11-unix directory.
                    '-nolisten', 'tcp', '-nolisten', 'unix', '-listen', 'local',
                    '-rfbport', '-1', '-rfbunixpath', str(directory / 'rfb.sock'),
                    '-rfbunixmode', '0600', '-SecurityTypes', 'None', '-auth', str(authority),
                    '-localhost', '-AlwaysShared', '-AcceptCutText=0', '-SendCutText=0',
                ], pass_fds=(write_fd,), stdin=subprocess.DEVNULL, stdout=server_log, stderr=server_log)
                processes.append(server)
            if not select.select([display_pipe], [], [], 12)[0] or server.poll() is not None:
                detail = (directory / 'server.log').read_text(errors='replace')[-1000:].strip()
                raise RuntimeError(f'No se pudo iniciar la pantalla privada de Linux. {detail}')
            display = display_pipe.readline().strip()
        if not display.isdigit():
            raise RuntimeError('Linux no devolvió un número de pantalla válido.')

        # GTK, Qt, SDL and Electron look for WSLg's Wayland socket (wayland-0) even without WAYLAND_DISPLAY, and
        # their windows would open on the Windows desktop instead of this private screen.
        env = dict(os.environ, DISPLAY=':' + display.decode(), XAUTHORITY=str(authority), XDG_SESSION_TYPE='x11',
                   GDK_BACKEND='x11', QT_QPA_PLATFORM='xcb', SDL_VIDEODRIVER='x11', CLUTTER_BACKEND='x11',
                   MOZ_ENABLE_WAYLAND='0', ELECTRON_OZONE_PLATFORM_HINT='x11', OZONE_PLATFORM='x11')
        for key in ('WAYLAND_DISPLAY', 'WAYLAND_SOCKET', 'APPDIR'):
            env.pop(key, None)
        for key in tuple(env):
            if key.startswith('MAQUINA_APPIMAGE_'):
                del env[key]
        paths = env.get('PATH', '').split(':')
        env['PATH'] = ':'.join([*filter(None, target.env.get('PATH', '').split(':')), *paths,
                                *(path for path in ('/usr/local/bin', '/usr/bin', '/bin', '/snap/bin') if path not in paths)])
        env.update({key: value for key, value in target.env.items() if key != 'PATH'})
        config = directory / 'openbox.xml'
        config.write_text('''<openbox_config xmlns="http://openbox.org/3.4/rc">
  <applications><application type="normal"><decor>no</decor><maximized>yes</maximized></application></applications>
</openbox_config>''', encoding='utf-8')
        screen = DisplayReadiness(env)
        wm = subprocess.Popen([wm_bin, '--config-file', str(config)], env=env, stdin=subprocess.DEVNULL,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        processes.append(wm)
        deadline = time.monotonic() + 5
        while not screen.has_property(screen.wm):
            if wm.poll() is not None or time.monotonic() >= deadline:
                raise RuntimeError('No se pudo iniciar el gestor de ventanas de Linux.')
            if select.select([sys.stdin.buffer], [], [], 0.025)[0]:
                return

        for position, argv in enumerate(target.attempts):
            output = bytearray()
            app = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                   env=env, cwd=target.cwd, start_new_session=True)
            groups.append(app)
            capture = threading.Thread(target=app_output, args=(app, output), daemon=True)
            capture.start()
            deadline = time.monotonic() + 90
            exited = None
            while True:
                if server.poll() is not None or wm.poll() is not None:
                    raise RuntimeError('Se cerró la pantalla privada de Linux.')
                if screen.has_property(screen.clients):
                    say('READY')
                    threading.Thread(target=report_icon, args=(app, target), daemon=True).start()
                    supervise(app, server, screen)
                    return
                code = app.poll()
                if code is not None:
                    # Launchers may hand the window to a child process and exit right away.
                    exited = exited or time.monotonic()
                    if code != 0 or time.monotonic() - exited > 8:
                        break
                if time.monotonic() >= deadline:
                    raise RuntimeError('La aplicación de Linux no mostró una ventana a tiempo.')
                if select.select([sys.stdin.buffer], [], [], 0.025)[0]:
                    return
            capture.join(timeout=0.1)
            message = bytes(output).decode(errors='replace').strip()
            if missing := re.findall(r'error while loading shared libraries: ([^:\s]+):', message):
                raise MissingLibraries(missing)
            if position + 1 == len(target.attempts) or 'fuse' not in message.lower():
                if not message and app.returncode == 0:
                    raise RuntimeError('La aplicación se cerró sin mostrar una ventana. Si ya estaba abierta en Linux, '
                                       'ciérrala y vuelve a intentarlo.')
                raise RuntimeError(message[-2400:] or f'La aplicación de Linux se cerró con código {app.returncode}.')
    finally:
        if screen and server.poll() is None:
            screen.close(screen.display)
        for process in reversed(groups):
            stop(process)
        for process in reversed(processes):
            if process.poll() is None:
                process.terminate()
        for process in [*reversed(groups), *reversed(processes)]:
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                kill(process) if process in groups else process.kill()
                process.wait()
        for process in groups:
            # Helpers started by the app (zygotes, crash handlers) share its process group.
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except OSError:
                pass
        shutil.rmtree(directory)


def supervise(app, server, screen):
    """Keeps the screen until Windows closes it, the app quits, or a launcher's last window goes away."""
    empty_since = None
    while server.poll() is None:
        if select.select([sys.stdin.buffer], [], [], 0.25)[0]:
            return
        try:
            screen.keep_on_screen()
        except (OSError, ValueError):
            pass
        if app.poll() is None:
            continue
        if screen.has_property(screen.clients):
            empty_since = None
        elif empty_since is None:
            empty_since = time.monotonic()
        elif time.monotonic() - empty_since > 1.5:
            return


if __name__ == '__main__':
    mode = os.environ['MAQUINA_APPIMAGE_MODE']
    try:
        if mode == 'attach':
            bridge(Path('/tmp') / ('maquina-appimage-' + os.environ['MAQUINA_APPIMAGE_SESSION']) / 'rfb.sock')
        elif mode == 'prepare':
            say('PREPARED', json.dumps(prepare(windows_source(), os.environ['MAQUINA_APPIMAGE_KIND'])))
        elif mode == 'uninstall':
            uninstall(windows_source(), os.environ['MAQUINA_APPIMAGE_KIND'])
        elif mode == 'libraries':
            install_libraries(os.environ['MAQUINA_APPIMAGE_LIBS'].split())
        elif mode == 'forget':
            if cache_dir().exists():
                remove_tree(cache_dir())
                say('REMOVED', 'files')
        else:
            launch(Path('/tmp') / ('maquina-appimage-' + os.environ['MAQUINA_APPIMAGE_SESSION']))
    except MissingLibraries as error:
        # Maquina installs them with the distribution's package manager (as root) and opens the app again.
        say('MISSING', ' '.join(error.names))
        print(str(error), file=sys.stderr, flush=True)
        sys.exit(1)
    except (OSError, RuntimeError, subprocess.SubprocessError, ValueError, KeyError, json.JSONDecodeError) as error:
        print(str(error) or type(error).__name__, file=sys.stderr, flush=True)
        sys.exit(1)
