"""Independent implementation of Handover crypto v1 (see src/handover.ts), using the
Python `cryptography` package. It writes vectors.json; the TypeScript tests must
reproduce every value byte for byte.

    python3 -I packages/crypto/test/make-vectors.py
"""
import hashlib
import hmac
import json
import os
import struct

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

RAW = dict(encoding=serialization.Encoding.Raw, format=serialization.PublicFormat.Raw)


def hx(b: bytes) -> str:
    return "0x" + b.hex()


def hkdf(ikm: bytes, info: bytes) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=None, info=info).derive(ikm)


def u64(n: int) -> bytes:
    return struct.pack(">Q", n)


seed = bytes(range(32))
d_priv = hashlib.sha256(b"test deliverer x25519").digest()
b_priv = hashlib.sha256(b"test buyer x25519").digest()
sk_priv = hashlib.sha256(b"test deliverer ed25519").digest()
rk_priv = hashlib.sha256(b"test buyer review ed25519").digest()
nonce = bytes(range(1, 13))
slot = 3
request_id = 42
request_text = "Can you record a 30-second hello for my sister Ama?".encode()
deliverable = b"Here is your video. Happy birthday, Ama!"
preview = b"Here is your video..."
review_text = "Lovely, she cried. Five stars."
rating = 5

d = X25519PrivateKey.from_private_bytes(d_priv)
b = X25519PrivateKey.from_private_bytes(b_priv)
sk = Ed25519PrivateKey.from_private_bytes(sk_priv)
D = d.public_key().public_bytes(**RAW)
B = b.public_key().public_bytes(**RAW)
VK = sk.public_key().public_bytes(**RAW)
rk = Ed25519PrivateKey.from_private_bytes(rk_priv)
RK = rk.public_key().public_bytes(**RAW)

slots = []
for i in range(5):
    p = hmac.new(seed, f"delivered/v1/{i}".encode(), hashlib.sha256).digest()
    slots.append({"slot": i, "preimage": hx(p), "paymentHash": hx(hashlib.sha256(p).digest())})
P = bytes.fromhex(slots[slot]["preimage"][2:])
H = hashlib.sha256(P).digest()

Z = d.exchange(b.public_key())
assert Z == b.exchange(d.public_key())

req_key = hkdf(Z, b"delivered/v1/request" + B + D)
sealed_request = nonce + AESGCM(req_key).encrypt(nonce, request_text, B + D)

content_key = hkdf(P + Z, b"delivered/v1/content" + H)
sealed_deliverable = nonce + AESGCM(content_key).encrypt(nonce, deliverable, H)

batch_msg = b"delivered/v1/slots" + b"".join(u64(s["slot"]) + bytes.fromhex(s["paymentHash"][2:]) for s in slots)
commit_msg = (b"delivered/v1/commitment" + u64(request_id) + H + hashlib.sha256(sealed_deliverable).digest()
              + B + RK + hashlib.sha256(preview).digest())
commit_msg_no_preview = (b"delivered/v1/commitment" + u64(request_id) + H + hashlib.sha256(sealed_deliverable).digest()
                         + B + RK + hashlib.sha256(b"").digest())
review_msg = (b"delivered/v1/review" + u64(request_id) + H + bytes([rating, 1])
              + hashlib.sha256(review_text.encode()).digest())

# Pooled: one file under a random content key, the key wrapped to this backer.
content_key_ck = hashlib.sha256(b"test pooled content key").digest()
pooled_key = hkdf(content_key_ck, b"delivered/v1/pooled-content" + u64(request_id))
sealed_pooled = nonce + AESGCM(pooled_key).encrypt(nonce, deliverable, u64(request_id))
wrap_key = hkdf(P + Z, b"delivered/v1/wrap" + H)
wrapped = nonce + AESGCM(wrap_key).encrypt(nonce, content_key_ck, H)
pooled_commit_msg = (b"delivered/v1/pooled-commitment" + u64(request_id) + H + hashlib.sha256(sealed_pooled).digest()
                     + hashlib.sha256(wrapped).digest() + B + RK + hashlib.sha256(preview).digest())

leave_msg = b"delivered/v1/leave" + u64(request_id) + H

# Subcontracting: the deliverer hands the request to S; S seals with K_i and signs the commitment.
s_x_priv = hashlib.sha256(b"test subcontractor x25519").digest()
s_sk_priv = hashlib.sha256(b"test subcontractor ed25519").digest()
s_x = X25519PrivateKey.from_private_bytes(s_x_priv)
s_sk = Ed25519PrivateKey.from_private_bytes(s_sk_priv)
SX = s_x.public_key().public_bytes(**RAW)
SVK = s_sk.public_key().public_bytes(**RAW)
margin = 2_0000_0000
payout = 9_0000_0000
Z_AS = d.exchange(s_x.public_key())
assert Z_AS == s_x.exchange(d.public_key())
handoff_ad = u64(request_id) + H
handoff_key = hkdf(Z_AS, b"delivered/v1/handoff" + handoff_ad)
handoff_plain = json.dumps({"text": request_text.decode(), "contentKey": hx(content_key)}, separators=(",", ":")).encode()
sealed_handoff = nonce + AESGCM(handoff_key).encrypt(nonce, handoff_plain, handoff_ad)
delegation_msg = b"delivered/v1/subcontract" + u64(request_id) + H + SVK + SX + u64(margin)
held_msg = b"delivered/v1/sub-held" + u64(request_id) + H + u64(payout)
end_msg = b"delivered/v1/sub-end" + u64(request_id) + H
margin_invoice = "fibt-test-margin-invoice-1999000000"
margin_key = hkdf(Z_AS, b"delivered/v1/sub-margin-key" + handoff_ad)
sealed_margin = nonce + AESGCM(margin_key).encrypt(nonce, margin_invoice.encode(), handoff_ad)
margin_msg = b"delivered/v1/sub-margin" + u64(request_id) + H + hashlib.sha256(sealed_margin).digest()

vectors = {
    "note": "Generated by make-vectors.py with the Python cryptography package. Do not edit by hand.",
    "seed": hx(seed),
    "slots": slots,
    "deliverer": {"x25519": {"privateKey": hx(d_priv), "publicKey": hx(D)}, "ed25519": {"privateKey": hx(sk_priv), "publicKey": hx(VK)}},
    "buyer": {"x25519": {"privateKey": hx(b_priv), "publicKey": hx(B)}, "review": {"privateKey": hx(rk_priv), "publicKey": hx(RK)}},
    "sharedSecret": hx(Z),
    "nonce": hx(nonce),
    "request": {"plaintext": request_text.decode(), "key": hx(req_key), "sealed": hx(sealed_request)},
    "deliverable": {"slot": slot, "plaintext": deliverable.decode(), "key": hx(content_key), "sealed": hx(sealed_deliverable)},
    "slotBatch": {"message": hx(batch_msg), "signature": hx(sk.sign(batch_msg))},
    "commitment": {
        "requestId": request_id, "preview": preview.decode(),
        "message": hx(commit_msg), "signature": hx(sk.sign(commit_msg)),
        "messageNoPreview": hx(commit_msg_no_preview),
    },
    "pooled": {
        "contentKey": hx(content_key_ck), "key": hx(pooled_key), "sealed": hx(sealed_pooled),
        "wrapKey": hx(wrap_key), "wrapped": hx(wrapped),
        "message": hx(pooled_commit_msg), "signature": hx(sk.sign(pooled_commit_msg)),
    },
    "leave": {"message": hx(leave_msg), "signature": hx(rk.sign(leave_msg))},
    "subcontract": {
        "x25519": {"privateKey": hx(s_x_priv), "publicKey": hx(SX)},
        "ed25519": {"privateKey": hx(s_sk_priv), "publicKey": hx(SVK)},
        "margin": str(margin), "payout": str(payout),
        "sharedSecret": hx(Z_AS), "handoffKey": hx(handoff_key),
        "handoffPlaintext": handoff_plain.decode(), "handoffSealed": hx(sealed_handoff),
        "delegation": {"message": hx(delegation_msg), "signature": hx(sk.sign(delegation_msg))},
        "commitmentBySub": hx(s_sk.sign(commit_msg)),
        "held": {"message": hx(held_msg), "signature": hx(s_sk.sign(held_msg))},
        "end": {"message": hx(end_msg), "signature": hx(sk.sign(end_msg))},
        "marginInvoice": {
            "plaintext": margin_invoice, "key": hx(margin_key), "sealed": hx(sealed_margin),
            "message": hx(margin_msg), "signature": hx(sk.sign(margin_msg)),
        },
    },
    "review": {"rating": rating, "text": review_text, "showPreview": True, "message": hx(review_msg), "signature": hx(rk.sign(review_msg))},
}

out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "vectors.json")
with open(out, "w") as f:
    json.dump(vectors, f, indent=2)
    f.write("\n")
print("wrote", out)
