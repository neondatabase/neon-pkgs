/**
 * The shared libraries the python314 runtime image provides, one soname per line, sorted:
 * a verbatim copy of the image's `system-libraries.txt`. A compiled file in a bundle may
 * only need these, or libraries shipped in its own wheel.
 *
 * A library, once in a published image, is never removed, so the list only grows and an
 * out-of-date copy only makes an older CLI stricter. Update it by pasting the image's
 * current file over the text below.
 *
 * Provisional: generated from an Ubuntu 26.04 container with the image's documented
 * packages (python3.14, libpq5, and the wheel standard's base-system libraries) until the
 * image publishes its own list.
 */
const SYSTEM_LIBRARIES_TXT = `ld-linux-aarch64.so.1
libBrokenLocale.so.1
libacl.so.1
libanl.so.1
libapt-pkg.so.7.0
libapt-private.so.0.0
libatomic.so.1
libattr.so.1
libaudit.so.1
libblkid.so.1
libbsd.so.0
libbz2.so.1.0
libc.so.6
libc_malloc_debug.so.0
libcap-ng.so.0
libcom_err.so.2
libcrypt.so.1
libcrypto.so.3
libdb-5.3.so
libdebconfclient.so.0
libdl.so.2
libdrop_ambient.so.0
libe2p.so.2
libexpat.so.1
libexpatw.so.1
libext2fs.so.2
libffi.so.8
libformw.so.6
libgcc_s.so.1
libgcrypt.so.20
libgio-2.0.so.0
libglib-2.0.so.0
libgmodule-2.0.so.0
libgmp.so.10
libgobject-2.0.so.0
libgpg-error.so.0
libgssapi_krb5.so.2
libgthread-2.0.so.0
libhistory.so.8
libk5crypto.so.3
libkeyutils.so.1
libkrb5.so.3
libkrb5support.so.0
liblber.so.2
libldap.so.2
liblz4.so.1
liblzma.so.5
libm.so.6
libmd.so.0
libmemusage.so
libmenuw.so.6
libmount.so.1
libmvec.so.1
libncursesw.so.6
libnsl.so.1
libnss_compat.so.2
libnss_dns.so.2
libnss_files.so.2
libnss_hesiod.so.2
libpam.so.0
libpam_misc.so.0
libpamc.so.0
libpanelw.so.6
libpcprofile.so
libpcre2-8.so.0
libpq.so.5
libproc2.so.0
libpthread.so.0
libreadline.so.8
libresolv.so.2
librt.so.1
libsasl2.so.2
libseccomp.so.2
libselinux.so.1
libsemanage.so.2
libsepol.so.2
libsmartcols.so.1
libsqlite3.so.0
libss.so.2
libssl.so.3
libstdc++.so.6
libsystemd.so.0
libthread_db.so.1
libtic.so.6
libtinfo.so.6
libudev.so.1
libutil.so.1
libuuid.so.1
libxxhash.so.0
libz.so.1
libzstd.so.1
`;

export const SYSTEM_LIBRARIES: ReadonlySet<string> = new Set(
	SYSTEM_LIBRARIES_TXT.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "" && !line.startsWith("#")),
);
