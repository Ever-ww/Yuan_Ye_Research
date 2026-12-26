"""Exercise the real opener and wire format without sending any requests."""

from concurrent.futures import ThreadPoolExecutor
from email.utils import formatdate
from io import BytesIO
import json
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import patch
from urllib.error import URLError
from urllib.parse import parse_qs, quote_plus, urlsplit
from urllib.request import HTTPSHandler, ProxyHandler, build_opener

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend" / "src"))
from read import easyscholar as client  # noqa: E402


SECRET = "fake-+&-token"
VENUE = "期刊 A & B + C"


def response(data=None, *, status=200, headers=None):
    stream = BytesIO(data if isinstance(data, bytes) else json.dumps(data).encode())
    stream.status = stream.code = status
    stream.headers = headers or {}
    return stream


class EasyScholarClient(unittest.TestCase):
    def setUp(self):
        def replace(module, name, *args):
            mocked = patch.object(module, name, *args)
            self.addCleanup(mocked.stop)
            return mocked.start()

        replace(client, "_schedule", client._Schedule())
        replace(client, "build_opener", lambda cls: build_opener(ProxyHandler({}), cls))
        self.transport = replace(HTTPSHandler, "https_open")

    def test_publication_name_only_and_official_fields_in_display_order(self):
        self.transport.return_value = response({
            "code": 200, "msg": "SUCCESS", "data": {
                "officialRank": {
                    "all": {"ccf": "A", "sciif": "8.90", "sciUp": "计算机科学2区",
                            "sci": "Q1", "jci": 0, "private": "unknown"},
                    "select": {"ccf": "A"},
                },
                "customRank": {
                    "rankInfo": [{"uuid": "38581", "abbName": "CCF", "oneRankText": "A", "twoRankText": "B"}],
                    "rank": ["38581&&&2", "38581&&&2", "missing&&&1", "broken", 2, "38581&&&100"],
                },
            },
        })
        with self.assertNoLogs(level="INFO"):
            result = client.lookup(SECRET, VENUE)
        tags = result.metrics
        self.assertEqual(result.catalog, {tag["key"]: tag["label"] for tag in tags})
        self.transport.assert_called_once()
        request, = self.transport.call_args.args
        url = urlsplit(request.full_url)
        self.assertEqual(request.get_method(), "GET")
        self.assertEqual((url.scheme, url.netloc, url.path), ("https", "www.easyscholar.cc", "/open/getPublicationRank"))
        self.assertEqual(parse_qs(url.query), {"secretKey": [SECRET], "publicationName": [VENUE]})
        self.assertEqual(request.timeout, 10)
        self.assertTrue(self.transport.return_value.closed)
        self.assertRegex(tags[-1]["key"], r"^custom:[0-9a-f]{32}$")
        self.assertEqual(tags, [
            {"key": "sci", "label": "JCR", "value": "Q1"},
            {"key": "sciif", "label": "IF", "value": "8.90"},
            {"key": "ccf", "label": "CCF", "value": "A"},
            {"key": "sciUp", "label": "中科院升级版", "value": "计算机科学2区"},
            {"key": "jci", "label": "JCI", "value": "0"},
            {"key": tags[-1]["key"], "label": "自定义 · CCF", "value": "B"},
        ])

    def test_unknown_official_fields_are_selectable_but_secrets_and_unsafe_keys_are_not(self):
        result = client._parse({"code": 200, "data": {"officialRank": {
            "all": {
                "uibe": "B", "newRank_2026": "A", "新大学": "1", "empty": " ", "bad": False,
                "apiKey": "invalid", "secretKey": "invalid", "lang": SECRET, "__proto__": "invalid",
                "constructor": "invalid", "custom:1": "invalid", "<html>": "bad", "link": "https://test",
                "key-" + SECRET: "invalid", quote_plus(SECRET): "invalid", "x" * 81: "invalid",
            },
            "select": {"uibe": "C", "new-rank": 0, "newRank_2026": "wrong"},
        }}}, SECRET)
        self.assertEqual(result.metrics, [
            {"key": "uibe", "label": "对外经济贸易大学", "value": "B"},
            {"key": "newRank_2026", "label": "newRank_2026", "value": "A"},
            {"key": "新大学", "label": "新大学", "value": "1"},
            {"key": "new-rank", "label": "new-rank", "value": "0"},
        ])
        self.assertEqual(result.catalog, {
            "uibe": "对外经济贸易大学", "newRank_2026": "newRank_2026", "新大学": "新大学",
            "empty": "empty", "new-rank": "new-rank",
        })

    def test_empty_official_values_offer_options_and_only_known_variants_merge(self):
        result = client._parse({"code": 200, "data": {"officialRank": {
            "all": {"CPU": "A", "emptyField": "", "futureSchool": None, "caseX": None, "token": None},
            "select": {"cpu": "B", "emptyField": 0, "blank": "  ", "casex": "other", "secretKey": ""},
        }}}, SECRET)
        self.assertEqual(result.catalog, {
            "cpu": client.KNOWN_METRICS["cpu"], "emptyField": "emptyField", "futureSchool": "futureSchool",
            "caseX": "caseX", "blank": "blank", "casex": "casex",
        })
        self.assertEqual(result.metrics, [
            {"key": "cpu", "label": client.KNOWN_METRICS["cpu"], "value": "A"},
            {"key": "emptyField", "label": "emptyField", "value": "0"},
            {"key": "casex", "label": "casex", "value": "other"},
        ])

    def test_unmatched_custom_datasets_never_create_badges_or_expose_identifiers(self):
        custom = {"rankInfo": [
            {"uuid": "dataset-A", "fullName": "本校论文分区", "abbName": "校内", "oneRankText": "优秀"},
            {"uuid": "dataset-B", "name": "学科评估", "abbName": "评估"},
            {"uuid": "dataset-C", "fullName": "只含全称"},
            {"uuid": "dataset-D", "name": "同名", "abbName": "同名"},
            {"uuid": "dataset-E", "name": "<script>"},
            {"uuid": "dataset-F", "fullName": SECRET, "abbName": quote_plus(SECRET)},
            {"uuid": SECRET, "name": "invalid"}, {"uuid": None, "abbName": "invalid"},
            {"uuid": "invalid&&&1", "name": "invalid"}, {}, None,
        ]}
        for rank in (None, [], ["dataset-C&&&10", "dataset-B&&&0"], "not-an-array"):
            if rank is not None:
                custom["rank"] = rank
            result = client._parse({"code": 200, "data": {"customRank": custom}}, SECRET)
            self.assertEqual(result.metrics, [])
            self.assertCountEqual(result.catalog.values(), [
                "自定义 · 本校论文分区（校内）", "自定义 · 学科评估（评估）", "自定义 · 只含全称", "自定义 · 同名",
            ])
            for key in result.catalog:
                self.assertRegex(key, r"^custom:[0-9a-f]{32}$")
        custom["rank"] = ["dataset-A&&&1"]
        hit = client._parse({"code": 200, "data": {"customRank": custom}}, SECRET)
        self.assertEqual(hit.catalog, result.catalog)
        self.assertEqual(len(hit.metrics), 1)
        tag, = hit.metrics
        self.assertEqual(tag, {"key": tag["key"], "label": result.catalog[tag["key"]], "value": "优秀"})
        self.assertNotIn("dataset-", str(hit))

    def test_all_custom_ranks_have_stable_keys_independent_of_name_order_and_count(self):
        info = [{"uuid": f"user-{i}", "abbName": "校内分级", "oneRankText": f"等级 {i}"} for i in range(30)]
        ranks = [f"user-{i}&&&1" for i in range(30)]
        info.extend([
            {"uuid": "q", "abbName": SECRET, "oneRankText": "bad"},
            {"uuid": "r", "abbName": "大学", "oneRankText": quote_plus(SECRET)},
            {"uuid": SECRET, "abbName": "大学", "oneRankText": "bad"},
        ])
        ranks.extend(["q&&&1", "r&&&1", SECRET + "&&&1"])

        def parse():
            return client._parse({"code": 200, "data": {"customRank": {
                "rankInfo": info, "rank": ranks,
            }}}, SECRET).metrics

        original = parse()
        self.assertEqual(len(original), 30)
        self.assertEqual(len({m["key"] for m in original}), 30)
        self.assertNotIn("user-", str(original))
        info[0]["abbName"] = "校内目录"
        ranks.reverse()
        self.assertEqual([row["key"] for row in original], [row["key"] for row in reversed(parse())])
        self.assertEqual(parse()[-1]["label"], "自定义 · 校内目录")

    def test_empty_match_partial_results_and_no_echo(self):
        for data in (None, {}, {"officialRank": None}, {"officialRank": {"all": {}}},
                     {"customRank": {"rankInfo": [], "rank": []}}):
            self.assertEqual(client._parse({"code": 200, "data": data}, SECRET), client.Ranks([], {}))
        data = {"officialRank": {"select": {
            "sci": " Q2 ", "sciif": SECRET, "sciUp": quote_plus(SECRET), "sciBase": "a" * 81,
            "cssci": "<b>untrusted</b>", "ccf": False, "jci": {"secret": SECRET}, "eii": ["EI"],
        }}}
        self.assertEqual(client._parse({"code": "200", "data": data}, SECRET),
                         client.Ranks([{"key": "sci", "label": "JCR", "value": "Q2"}], {"sci": "JCR"}))

    def test_no_redirects_even_to_another_https_endpoint(self):
        self.transport.return_value = response(status=302, headers={"Location": "https://example.org/"})
        with self.assertRaises(client.EasyScholarError):
            client.lookup(SECRET, VENUE)
        self.transport.assert_called_once()
        self.assertTrue(self.transport.return_value.closed)

    def test_bad_input_is_not_sent(self):
        for secret, venue in (("", VENUE), (SECRET, "  ")):
            with self.assertRaises(client.EasyScholarError):
                client.lookup(secret, venue)
        self.transport.assert_not_called()

    def test_protocol_and_transport_failures_do_not_expose_secrets(self):
        for result, message in [
            (response({"code": 400, "msg": f"invalid secretKey {SECRET}"}), "权限"),
            (response(status=401), "权限"),
            (response(status=403), "权限"),
            (response(status=504), "超时"),
            (response(status=500), "失败"),
            (response({"code": 200, "data": {"officialRank": {"all": [SECRET]}}}), "格式"),
            (response({"code": 200}), "格式"),
            (response(b"not json"), "格式"),
            (response(b"x" * (client._MAX_BYTES + 1)), "过大"),
            (URLError(TimeoutError(SECRET)), "超时"),
            (URLError(SECRET), "网络"),
            (OSError(SECRET), "网络"),
        ]:
            with self.subTest(message=message), patch.object(client, "_schedule", client._Schedule()):
                self.transport.side_effect = [result]
                with self.assertRaisesRegex(client.EasyScholarError, message) as error:
                    client.lookup(SECRET, VENUE)
                self.assertNotIn(SECRET, str(error.exception))
                self.assertNotIn(VENUE, str(error.exception))

    def test_retry_after_applies_to_other_publications_without_waiting(self):
        for status, header in ((429, "9"), (503, formatdate(109, usegmt=True)), (200, "9")):
            with patch.object(client, "_schedule", client._Schedule()), patch.object(client, "time") as clock:
                clock.time.return_value = 100
                clock.monotonic.return_value = 10
                self.transport.side_effect = [
                    response({"code": 429}, status=status, headers={"Retry-After": header}),
                    response({"code": 200, "data": None}),
                ]
                with self.assertRaisesRegex(client.EasyScholarError, "频繁"):
                    client.lookup(SECRET, VENUE)
                clock.monotonic.return_value = 18
                with self.assertRaisesRegex(client.EasyScholarError, "频繁"):
                    client.lookup(SECRET, "Other")
                clock.monotonic.return_value = 19
                self.assertEqual(client.lookup(SECRET, "Other"), client.Ranks([], {}))
                clock.sleep.assert_not_called()

    def test_threads_share_the_two_per_second_limit(self):
        starts = []

        def send(_request):
            starts.append(time.monotonic())
            return response({"code": 200, "data": {}})

        self.transport.side_effect = send
        with ThreadPoolExecutor(max_workers=3) as pool:
            self.assertEqual(list(pool.map(lambda n: client.lookup(SECRET, f"Journal {n}"), range(3))),
                             [client.Ranks([], {})] * 3)
        self.assertEqual(len(starts), 3)
        self.assertGreaterEqual(starts[2] - starts[0], 1.0)
