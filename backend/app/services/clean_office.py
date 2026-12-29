"""Render the printable part of an Office file before the clean PDF pass.

Never return the intermediate PDF. It can contain links and document metadata.
The renderer runs in a fresh profile with no network or access to app data.
"""
import os
from pathlib import Path
import signal
import subprocess
import sys


# LibreOfficeKit document types. Reject fallback imports such as a file that
# was read as plain text when a spreadsheet was expected.
_OFFICE = {'.doc': 0, '.docx': 0, '.odt': 0, '.xls': 1, '.xlsx': 1, '.ods': 1, '.odp': 2}
_PROFILE = """<oor:items xmlns:oor="http://openoffice.org/2001/registry">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting">
 <prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop>
 <prop oor:name="DisableActiveContent" oor:op="fuse"><value>true</value></prop>
 <prop oor:name="BlockUntrustedRefererLinks" oor:op="fuse"><value>true</value></prop>
</item>
</oor:items>"""
_UNAVAILABLE = 78
_TIMEOUT = 12


def render_office(source: Path, suffix: str, work: Path) -> Path:
    """The caller owns the private work directory for the entire two-stage export."""
    from app.services.clean_pdf import CleanPdfError, MAX_INPUT_BYTES
    from app.services.decoder_slots import decoder_slot

    if suffix not in _OFFICE or not 0 < source.stat().st_size <= MAX_INPUT_BYTES:
        raise CleanPdfError
    program = os.environ.get('GEARCARGO_LIBREOFFICE_PROGRAM', '/usr/lib/libreoffice/program')
    with decoder_slot(), source.open('rb') as original, subprocess.Popen(
        [sys.executable, '-I', __file__, program, suffix],
        cwd=work, stdin=original, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        start_new_session=True, env={'PATH': os.defpath, 'LANG': 'C.UTF-8', 'MALLOC_ARENA_MAX': '2',
                                    'LD_LIBRARY_PATH': program},
    ) as process:
        try:
            status = process.wait(timeout=_TIMEOUT)
        except subprocess.TimeoutExpired:
            process.kill()
            raise CleanPdfError from None
    if status == _UNAVAILABLE:
        raise OSError('Office renderer unavailable')
    result = work / 'document.pdf'
    if status or result.is_symlink() or not result.is_file() or not 0 < result.stat().st_size <= MAX_INPUT_BYTES:
        raise CleanPdfError
    return result


def _restrict(program, work):
    """Fail closed if the Linux host cannot confine the renderer."""
    import ctypes as c
    import errno
    import struct

    libc = c.CDLL(None, use_errno=True)
    seccomp = c.CDLL('libseccomp.so.2')
    if libc.prctl(38, 1, 0, 0, 0):  # PR_SET_NO_NEW_PRIVS
        raise OSError
    # Landlock syscalls on Linux x86-64. ABI 3 includes file truncation.
    create, add, restrict = 444, 445, 446
    if os.uname().machine != 'x86_64' or libc.syscall(create, 0, 0, 1) < 3:
        raise OSError
    all_fs = (1 << 15) - 1
    write, read, listing = 2, 4, 8
    rules = libc.syscall(create, struct.pack('Q', all_fs), 8, 0)
    if rules < 0:
        raise OSError

    def allow(path, rights):
        fd = os.open(path, os.O_PATH)
        try:
            if libc.syscall(add, rules, 1, struct.pack('Qi', rights, fd), 0):
                raise OSError
        finally:
            os.close(fd)

    for path in (program.parent, '/usr/lib', '/usr/lib64', '/usr/share/fonts',
                 '/usr/share/fontconfig', '/usr/share/libreoffice', '/usr/share/locale', '/usr/share/liblangtag',
                 '/usr/share/zoneinfo', '/var/cache/fontconfig', '/etc/fonts', '/etc/libreoffice'):
        if os.path.isdir(path):
            allow(path, read | listing)
    for path in ('/etc/ld.so.cache', '/etc/localtime', '/dev/urandom'):
        if os.path.exists(path):
            allow(path, read)
    allow('/dev/null', read | write)
    # Only regular files and directories in this conversion's scratch space.
    remove_dir, remove_file, make_dir, make_file, truncate = 1 << 4, 1 << 5, 1 << 7, 1 << 8, 1 << 14
    allow(work, read | listing | write | remove_dir | remove_file | make_dir | make_file | truncate)
    if libc.syscall(restrict, rules, 0):
        raise OSError
    os.close(rules)

    seccomp.seccomp_init.restype = c.c_void_p
    policy = c.c_void_p(seccomp.seccomp_init(0x7fff0000))  # SCMP_ACT_ALLOW
    if not policy:
        raise OSError
    for name in (b'socket', b'connect', b'io_uring_setup'):
        number = seccomp.seccomp_syscall_resolve_name(name)
        if number < 0 or seccomp.seccomp_rule_add(policy, 0x50000 | errno.EPERM, number, 0):
            raise OSError
    if seccomp.seccomp_load(policy):
        raise OSError
    seccomp.seccomp_release(policy)


def _check_package(document):
    """Avoid the text importer displaying raw bytes of a damaged document."""
    from zipfile import BadZipFile, ZipFile

    if document.suffix in ('.doc', '.xls'):
        # A compound file has a header, sectors and a directory containing
        # the relevant document stream. An OLE signature alone isn't enough.
        data = document.read_bytes()
        names = ('WordDocument',) if document.suffix == '.doc' else ('Workbook', 'Book')
        if (not data.startswith(bytes.fromhex('d0cf11e0a1b11ae1')) or len(data) < 1536
                or len(data) % 512 or data[28:32] not in (b'\xfe\xff\x09\x00', b'\xfe\xff\x0c\x00')
                or not any((name + '\0').encode('utf-16le') in data for name in names)):
            sys.exit(2)
        return

    parts = {'.docx': 'word/document.xml', '.xlsx': 'xl/workbook.xml'}
    try:
        with ZipFile(document) as package:
            entries = package.infolist()
            if (len(entries) > 4096 or sum(item.file_size for item in entries) > 64 * 1024 * 1024
                    or any(item.flag_bits & 1 for item in entries)):
                sys.exit(2)
            main = package.getinfo(parts.get(document.suffix, 'content.xml'))
            if not main.file_size or package.testzip() is not None:
                sys.exit(2)
    except (BadZipFile, KeyError):
        sys.exit(2)


def _run(install_dir, suffix):
    import resource
    import shutil

    signal.alarm(_TIMEOUT)
    resource.setrlimit(resource.RLIMIT_CPU, (8, 8))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    # LibreOffice also maps its large read-only libraries and font data.
    resource.setrlimit(resource.RLIMIT_AS, (1024 * 1024 * 1024,) * 2)
    resource.setrlimit(resource.RLIMIT_DATA, (192 * 1024 * 1024,) * 2)
    resource.setrlimit(resource.RLIMIT_FSIZE, (10 * 1024 * 1024,) * 2)
    program = Path(install_dir).resolve(strict=True)
    work = Path.cwd()
    profile = work / 'profile'
    (profile / 'user').mkdir(parents=True)
    (profile / 'user' / 'registrymodifications.xcu').write_text(_PROFILE)
    document = work / ('document' + suffix)
    with document.open('xb') as stage:
        shutil.copyfileobj(sys.stdin.buffer, stage)
    with open(os.devnull, 'rb') as empty:
        os.dup2(empty.fileno(), 0)
    os.environ.update(HOME=str(work), TMPDIR=str(work), SAL_USE_VCLPLUGIN='svp', MAX_CONCURRENCY='1',
                      XDG_CONFIG_HOME=str(profile), XDG_CACHE_HOME=str(work / '.cache'))
    _check_package(document)
    _restrict(program, work)
    _convert(program, profile, document, work / 'document.pdf')


def _convert(program, profile, document, result):
    """Use the stable LibreOfficeKit C interface, without starting an office server."""
    import ctypes as c

    # Only the public prefix of each vtable in LibreOfficeKit.h is needed.
    ptr = c.c_void_p
    text = c.c_char_p

    class DocumentAPI(c.Structure):
        _fields_ = [('size', c.c_size_t), ('destroy', c.CFUNCTYPE(None, ptr)),
                    ('saveAs', c.CFUNCTYPE(c.c_int, ptr, text, text, text)),
                    ('getDocumentType', c.CFUNCTYPE(c.c_int, ptr))]

    class OfficeAPI(c.Structure):
        _fields_ = [('size', c.c_size_t), ('destroy', c.CFUNCTYPE(None, ptr)),
                    ('load', c.CFUNCTYPE(c.POINTER(c.POINTER(DocumentAPI)), ptr, text))]

    library = program / 'libsofficeapp.so'
    if not library.exists():
        library = program / 'libmergedlo.so'
    kit = c.CDLL(str(library), mode=c.RTLD_GLOBAL)
    init = kit.libreofficekit_hook_2
    init.argtypes = [text, text]
    init.restype = c.POINTER(c.POINTER(OfficeAPI))
    office = init(bytes(program), profile.as_uri().encode())
    if not office or office[0][0].size < c.sizeof(OfficeAPI):
        raise OSError
    doc = office[0][0].load(office, document.as_uri().encode())
    if (not doc or doc[0][0].size < c.sizeof(DocumentAPI)
            or doc[0][0].getDocumentType(doc) != _OFFICE[document.suffix]):
        os._exit(2)
    ok = doc[0][0].saveAs(doc, result.as_uri().encode(), b'pdf', None)
    # saveAs is synchronous. End the single-use process here instead of
    # running the Office GUI shutdown sequence from an embedded runtime.
    os._exit(0 if ok else 2)


if __name__ == '__main__':
    try:
        _run(*sys.argv[1:])
    except OSError:
        sys.exit(_UNAVAILABLE)
