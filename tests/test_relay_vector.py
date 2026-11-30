"""Verify the browser's deterministic interoperability vector with native Mac crypto."""

import base64
import ctypes
import hashlib
import sys
import unittest


def base64url(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=")


class RelayVectorTest(unittest.TestCase):
    @unittest.skipUnless(sys.platform == "darwin", "the independent cipher implementation is macOS CommonCrypto")
    def test_browser_vector(self):
        seed = bytes(range(32))
        sid = base64url(bytes(range(32, 48)))
        rid = base64url(bytes(range(48, 64)))
        iv = bytes(range(64, 76))

        def derive(label):
            return hashlib.sha256(b"genie-desk/v1/" + label + b"\0" + seed).digest()

        proof = base64url(derive(b"login"))
        self.assertEqual(proof, b"NipdjKW8QUAjnlyeWYYHSUM8Y6iSo8QN57ej87sshJQ")
        self.assertEqual(hashlib.sha256(proof).hexdigest(), "5df6a7c431c075b9ec817b17ff2b7a9cc66306143575abb955166afc62ccb578")
        aad = b"genie-desk/v1/" + sid + b"/" + rid + b"/request"
        plaintext = b'{"operation":"snapshot","payload":{}}'
        key = derive(b"aes")

        encrypt = ctypes.CDLL("/usr/lib/system/libcommonCrypto.dylib").CCCryptorGCMOneshotEncrypt
        data, length = ctypes.c_void_p, ctypes.c_size_t
        encrypt.argtypes = [ctypes.c_uint, data, length, data, length, data, length, data, length, data, data, length]
        encrypt.restype = ctypes.c_int
        out = ctypes.create_string_buffer(len(plaintext))
        tag = ctypes.create_string_buffer(16)
        status = encrypt(0, key, len(key), iv, len(iv), aad, len(aad), plaintext, len(plaintext), out, tag, len(tag))
        self.assertEqual(status, 0)
        self.assertEqual(base64url(out.raw + tag.raw), b"oON4vCiOgiScGUR1mwGh9NOVkDGLV37kPYpMInDFz5_N5GbejLtP-ePjDiz-FPJpx06HbZ0")


if __name__ == "__main__":
    unittest.main()
