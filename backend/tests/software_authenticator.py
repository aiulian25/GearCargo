"""A WebAuthn authenticator in software, for tests that leave py_webauthn unstubbed.

It makes a real P-256 key, a real attestation and real signatures, in the shape a browser
hands to the server after the device's own lock is passed. The server code under test and
py_webauthn then verify them exactly as they verify a phone or a security key.
"""

import hashlib
import json
import secrets

import cbor2
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from webauthn.helpers import bytes_to_base64url

CREDENTIAL_ID_BYTES = 32
COORDINATE_BYTES = 32
SIGN_COUNT_BYTES = 4
CREDENTIAL_ID_LENGTH_BYTES = 2
NO_AUTHENTICATOR_MODEL = bytes(16)
BYTE_ORDER = 'big'

FLAG_USER_PRESENT = 0x01
FLAG_USER_VERIFIED = 0x04
FLAG_ATTESTED_CREDENTIAL = 0x40

CEREMONY_CREATE = 'webauthn.create'
CEREMONY_GET = 'webauthn.get'
ATTESTATION_NONE = 'none'
CREDENTIAL_TYPE = 'public-key'
TRANSPORT_INTERNAL = 'internal'

# COSE_Key labels and values (RFC 9053) for an ES256 key on P-256.
COSE_KEY_TYPE, COSE_ALGORITHM, COSE_CURVE, COSE_X, COSE_Y = 1, 3, -1, -2, -3
COSE_EC2, COSE_ES256, COSE_P256 = 2, -7, 1


class SoftwareAuthenticator:
    """One passkey on one device. The device passes its own lock and counts its uses unless a test says otherwise."""

    def __init__(self, relying_party_id, origin):
        self.relying_party_id = relying_party_id
        self.origin = origin
        self.private_key = ec.generate_private_key(ec.SECP256R1())
        self.credential_id = secrets.token_bytes(CREDENTIAL_ID_BYTES)
        self.sign_count = 0
        self.user_handle = None
        self.user_verified = True
        # A passkey synced between a person's devices keeps none: it reports zero for ever.
        self.keeps_counter = True

    def create(self, options):
        """Answer enrolment options the way ``navigator.credentials.create`` does."""
        self.user_handle = options['user']['id']
        attestation = cbor2.dumps({
            'fmt': ATTESTATION_NONE,
            'attStmt': {},
            'authData': self._authenticator_data(attested=True),
        })
        return self._credential({
            'clientDataJSON': bytes_to_base64url(self._client_data(options['challenge'], CEREMONY_CREATE)),
            'attestationObject': bytes_to_base64url(attestation),
            'transports': [TRANSPORT_INTERNAL],
        })

    def get(self, options):
        """Answer sign-in options the way ``navigator.credentials.get`` does."""
        if self.keeps_counter:
            self.sign_count += 1
        client_data = self._client_data(options['challenge'], CEREMONY_GET)
        authenticator_data = self._authenticator_data(attested=False)
        signature = self.private_key.sign(
            authenticator_data + hashlib.sha256(client_data).digest(), ec.ECDSA(hashes.SHA256()))
        return self._credential({
            'clientDataJSON': bytes_to_base64url(client_data),
            'authenticatorData': bytes_to_base64url(authenticator_data),
            'signature': bytes_to_base64url(signature),
            'userHandle': self.user_handle,
        })

    def _credential(self, response):
        credential_id = bytes_to_base64url(self.credential_id)
        return {'id': credential_id, 'rawId': credential_id, 'type': CREDENTIAL_TYPE,
                'response': response, 'clientExtensionResults': {}}

    def _client_data(self, challenge, ceremony):
        return json.dumps({'type': ceremony, 'challenge': challenge,
                           'origin': self.origin, 'crossOrigin': False}).encode()

    def _authenticator_data(self, attested):
        data = (hashlib.sha256(self.relying_party_id.encode()).digest() + bytes([self._flags(attested)])
                + self.sign_count.to_bytes(SIGN_COUNT_BYTES, BYTE_ORDER))
        if not attested:
            return data
        return (data + NO_AUTHENTICATOR_MODEL
                + len(self.credential_id).to_bytes(CREDENTIAL_ID_LENGTH_BYTES, BYTE_ORDER)
                + self.credential_id + self._public_key())

    def _flags(self, attested):
        flags = FLAG_USER_PRESENT
        if self.user_verified:
            flags |= FLAG_USER_VERIFIED
        if attested:
            flags |= FLAG_ATTESTED_CREDENTIAL
        return flags

    def _public_key(self):
        numbers = self.private_key.public_key().public_numbers()
        return cbor2.dumps({
            COSE_KEY_TYPE: COSE_EC2,
            COSE_ALGORITHM: COSE_ES256,
            COSE_CURVE: COSE_P256,
            COSE_X: numbers.x.to_bytes(COORDINATE_BYTES, BYTE_ORDER),
            COSE_Y: numbers.y.to_bytes(COORDINATE_BYTES, BYTE_ORDER),
        })
