"""Independent implementation of sealed-circles crypto v1 (see src/circles.ts), using the
Python `cryptography` package. It writes circle-vectors.json; the TypeScript tests must
reproduce every value byte for byte.

    python3 -I packages/crypto/test/make-circle-vectors.py
"""
import hashlib
import json
import os
import struct

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

RAW = dict(encoding=serialization.Encoding.Raw, format=serialization.PublicFormat.Raw)


def hx(b: bytes) -> str:
    return "0x" + b.hex()


def sha(b: bytes) -> bytes:
    return hashlib.sha256(b).digest()


def hkdf(ikm: bytes, info: bytes) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=None, info=info).derive(ikm)


def u8(n): return bytes([n])
def u16(n): return struct.pack(">H", n)
def u32(n): return struct.pack(">I", n)
def u64(n): return struct.pack(">Q", n)


def x25519(label: str):
    priv = sha(label.encode())
    k = X25519PrivateKey.from_private_bytes(priv)
    return k, k.public_key().public_bytes(**RAW), priv


def kp(label: str):
    _, pub, priv = x25519(label)
    return {"publicKey": hx(pub), "privateKey": hx(priv)}


def dh(priv_key, pub: bytes) -> bytes:
    return priv_key.exchange(X25519PublicKey.from_public_bytes(pub))


def pad(data: bytes, size: int) -> bytes:
    assert len(data) + 1 <= size
    return data + b"\x80" + bytes(size - len(data) - 1)


def nonce(i: int) -> bytes:
    return bytes((i + k) % 256 for k in range(12))


circle_id = bytes(range(0xA0, 0xB0))


def seal_to(recipient: bytes, plaintext: bytes, domain: bytes, extra: bytes, eph_label: str, n: bytes) -> bytes:
    e, E, _ = x25519(eph_label)
    key = hkdf(dh(e, recipient), domain + circle_id + extra + E + recipient)
    return E + n + AESGCM(key).encrypt(n, plaintext, circle_id + E)


# ---- onion: 3 shufflers, one draw key ----
shuffler_labels = ["vec shuffler 0", "vec shuffler 1", "vec shuffler 2"]
shufflers = [x25519(l)[1] for l in shuffler_labels]
_, draw_pub, _ = x25519("vec member draw")
attempt = 2
blob = draw_pub
for j in reversed(range(3)):
    blob = seal_to(shufflers[j], blob, b"circles/v1/layer", u8(attempt) + u8(j), f"vec layer eph {j}", nonce(10 + j))
onion = blob
assert len(onion) == 32 + 3 * 60

# ---- card ----
card_text = b"Likes: maps, lighthouses. Avoid: horror. Formats: fic, art."
_, giver_draw_pub, _ = x25519("vec giver draw")
card = seal_to(giver_draw_pub, pad(card_text, 4096), b"circles/v1/card", b"", "vec card eph", nonce(20))

# ---- piece ----
_, recip_pub, _ = x25519("vec recipient draw")
_, opening_pub, _ = x25519("vec opening")
e, E, _ = x25519("vec piece eph")
Z = dh(e, recip_pub)
Zo = dh(e, opening_pub)
header = json.dumps({"name": "map.txt", "type": "text/plain"}, separators=(",", ":")).encode()
content = b"Where the Map Ends"
plain = u32(len(header)) + header + content
body_n, tag_n = nonce(30), nonce(31)
body_key = hkdf(Z + Zo, b"circles/v1/piece" + circle_id + E + recip_pub)
body = body_n + AESGCM(body_key).encrypt(body_n, pad(plain, 16 * 1024 - 28), circle_id + E)
hint = "a 3,000-word fic".encode()
tag_plain = u8(1) + sha(body) + u8(1) + u32(len(hint)) + hint
tag_key = hkdf(Z, b"circles/v1/tag" + circle_id + E + recip_pub)
tag = E + tag_n + AESGCM(tag_key).encrypt(tag_n, pad(tag_plain, 48 * 1024 - 32 - 28), circle_id + E)
assert len(tag) == 48 * 1024

# ---- circle key ----
C = sha(b"vec circle key")
ck_key = hkdf(C, b"circles/v1/circle" + circle_id + b"waiting")
waiting_plain = b"Likes: maps"
waiting = nonce(40) + AESGCM(ck_key).encrypt(nonce(40), waiting_plain, circle_id + b"waiting")
_, maker_pub, _ = x25519("vec maker")
c_for_maker = seal_to(maker_pub, C, b"circles/v1/on-call", b"", "vec on-call eph", nonce(41))

# ---- chip in ----
maker_k, _, _ = x25519("vec maker")
_, honoree_pub, _ = x25519("vec honoree")
request_id = 7
content_key = sha(b"vec chip-in content key")
w_key = hkdf(dh(maker_k, honoree_pub) + dh(maker_k, opening_pub), b"circles/v1/chip-in" + circle_id + u64(request_id))
w_h = nonce(50) + AESGCM(w_key).encrypt(nonce(50), content_key, circle_id + u64(request_id))
gift_ciphertext = b"vec chip-in ciphertext"
gift_msg = b"circles/v1/gift" + circle_id + u64(request_id) + sha(gift_ciphertext) + sha(w_h) + honoree_pub + opening_pub

# ---- after the opening: shelf, invites, record ----
shelf_plain = b"vec shelf item"
shelf_key = hkdf(C, b"circles/v1/shelf" + circle_id + nonce(60))
shelf = nonce(60) + AESGCM(shelf_key).encrypt(nonce(60), shelf_plain, circle_id)
invite_plain = b'{"code":"vec-code"}'
invite = seal_to(x25519("vec member ik")[1], pad(invite_plain, 512), b"circles/v1/invite", b"", "vec invite eph", nonce(61))

# ---- messages ----
final_list = [x25519(f"vec final {i}")[1] for i in range(4)]
enc_list = u32(len(final_list)) + b"".join(u32(len(b)) + b for b in final_list)
final_hash = sha(enc_list)
opens_at = 1_797_000_000_000
record = sha(b"circles/v1/hat" + circle_id + final_hash + opening_pub + u64(opens_at) + u16(4))
in_hash, out_hash = sha(b"in"), sha(b"out")
round_msg = b"circles/v1/round" + circle_id + u8(attempt) + u8(1) + in_hash + out_hash
go_msg = b"circles/v1/go" + circle_id + u8(attempt) + u8(1) + final_hash
body_json = b'{"x":1}'
action_msg = b"circles/v1/action" + circle_id + u8(4) + b"seal" + sha(body_json) + u64(1_797_000_000_123)
claim_msg = b"circles/v1/claim" + circle_id + draw_pub
piece_sig_msg = b"circles/v1/piece-sig" + circle_id + recip_pub + sha(content) + sha(u8(1) + hint)
ik_pub = x25519("vec member ik")[1]
record_msg = b"circles/v1/record" + circle_id + x25519("vec member ik")[1]
showed_msg = b"circles/v1/showed-up" + circle_id + ik_pub + u8(4) + b"mika" + u64(1_796_900_000_000) + record

ivk = Ed25519PrivateKey.from_private_bytes(sha(b"vec member ed25519"))
go_sig = ivk.sign(go_msg)

# ---- shuffler order: host first, then by SHA-256(domain ‖ circle_id ‖ IK) ----
member_iks = [x25519(f"vec ik {i}")[1] for i in range(8)]
host = member_iks[5]
others = sorted((m for m in member_iks if m != host), key=lambda m: sha(b"circles/v1/shuffler" + circle_id + m))
order = [host] + others[:4]

vectors = {
    "circleId": hx(circle_id),
    "keys": {l: kp(l) for l in shuffler_labels + [
        "vec member draw", "vec giver draw", "vec recipient draw", "vec opening", "vec maker", "vec honoree",
        "vec card eph", "vec piece eph", "vec on-call eph", "vec member ik", "vec invite eph",
    ] + [f"vec layer eph {j}" for j in range(3)] + [f"vec final {i}" for i in range(4)] + [f"vec ik {i}" for i in range(8)]},
    "nonce": {str(i): hx(nonce(i)) for i in (10, 11, 12, 20, 30, 31, 40, 41, 50, 60, 61)},
    "onion": {"attempt": attempt, "blob": hx(onion)},
    "card": {"plaintext": card_text.decode(), "sealed": hx(card)},
    "piece": {"header": header.decode(), "content": content.decode(), "hint": hint.decode(),
              "tagSha256": hx(sha(tag)), "body": hx(body)},
    "circleKey": {"key": hx(C), "waitingPlain": waiting_plain.decode(), "waiting": hx(waiting), "forMaker": hx(c_for_maker)},
    "chipIn": {"requestId": request_id, "contentKey": hx(content_key), "wrapped": hx(w_h),
               "ciphertext": gift_ciphertext.decode(), "gift": hx(gift_msg)},
    "after": {"shelfPlain": shelf_plain.decode(), "shelf": hx(shelf), "invitePlain": invite_plain.decode(), "invite": hx(invite)},
    "messages": {
        "finalHash": hx(final_hash), "opensAt": opens_at, "record": hx(record),
        "inHash": hx(in_hash), "outHash": hx(out_hash), "round": hx(round_msg), "go": hx(go_msg),
        "actionBody": body_json.decode(), "action": hx(action_msg), "claim": hx(claim_msg),
        "pieceSig": hx(piece_sig_msg), "showedUp": hx(showed_msg), "recordJoin": hx(record_msg),
        "ivk": {"publicKey": hx(ivk.public_key().public_bytes(**RAW)), "privateKey": hx(sha(b"vec member ed25519"))},
        "goSig": hx(go_sig),
    },
    "shufflerOrder": [hx(m) for m in order],
}

with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "circle-vectors.json"), "w") as f:
    json.dump(vectors, f, indent=2)
print("wrote circle-vectors.json")
