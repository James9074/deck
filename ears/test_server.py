"""python -m unittest (in the container: /opt/ears/v/bin/python -m unittest). Without the engines."""
import asyncio, unittest
import numpy as np
import server as s

R = s.RATE
tone = lambda secs, amp=0.2: (amp * np.sin(np.arange(int(secs * R)) * 0.07)).astype(np.float32)
hush = lambda secs, amp=0.0005: (np.random.default_rng(1).normal(0, amp, int(secs * R))).astype(np.float32)
both = lambda *a: np.concatenate(a)


class Cut(unittest.TestCase):
    def test_goes_on_until_there_is_a_pause(self):
        self.assertIsNone(s.cut(both(tone(3), hush(1), tone(3))))            # short
        self.assertIsNone(s.cut(tone(14)))                                   # no pause yet
        self.assertAlmostEqual(s.cut(both(tone(8), hush(1), tone(4))) / R, 8.5, delta=0.3)
        self.assertAlmostEqual(s.cut(both(tone(7), hush(0.8), tone(2), hush(0.8), tone(1))) / R, 10.2, delta=0.3)  # the last one

    def test_and_not_for_ever(self):
        at = s.cut(both(tone(15), tone(0.4, 0.02), tone(4))) / R
        self.assertTrue(12 <= at <= 19); self.assertAlmostEqual(at, 15.2, delta=0.4)

    def test_hears_speech(self):
        self.assertTrue(s.has_speech(both(hush(1), tone(0.5), hush(1)))); self.assertFalse(s.has_speech(hush(3))); self.assertFalse(s.has_speech(np.zeros(0, np.float32))); self.assertFalse(s.has_speech(np.zeros(R, np.float32)))


class Words(unittest.TestCase):
    def test_what_whisper_makes_up_is_not_taken(self):
        for final, live, ok in (("push to Gitea", "push to Jidia", True), ("Desktop, Gaming PC, Gitea, Grafana, Postgres, OpenRouter, Atlas Map, GLM", "yes", False), ("thank you", "", False), ("", "some words", False), ("yes", "yes", True), ("a", "a b c d e f g h i j k l", False)): self.assertEqual(s.sane(final, live), ok, final)

    def test_names(self):
        self.assertEqual(s.names_of(["a", " a ", 5, "", "b  c", "x" * 99]), ["a", "b c", "x" * 60]); self.assertEqual(s.names_of("a"), []); self.assertEqual(s.prompt([]), ""); self.assertEqual(s.prompt(["A", "B"]), "A, B."); self.assertLess(len(s.prompt(["x" * 50] * 80)), 600)

    def test_parts_are_put_together(self):
        async def go():
            class E:
                using = 0; make = {"parakeet": None, "w": None}; n = []
                async def run(self, id, audio, names): self.n.append(id); return f"{id}{len(audio) // R}" if id == "w" else "some words here"
            e = E(); t = s.Take(e, ["A"], "w"); t.over(tone(2)); t.over(hush(2)); t.heard = (3 * R, "said before this"); t.over(tone(3)); out = await t.write(); return out, e.n
        (text, engine), ran = asyncio.run(go()); self.assertEqual((text, engine), ("w2 w3", "w")); self.assertEqual(sorted(ran), ["parakeet", "w", "w"])  # silence asks nobody; what was heard is not heard again


    def test_stopping_the_live_words_stops_no_part(self):
        async def go():
            class E:
                using = 0; make = {"parakeet": None}
                async def run(self, id, audio, names): await asyncio.sleep(0.05); return "heard"
            t = s.Take(E(), [], "parakeet"); t.over(tone(2)); w = asyncio.create_task(t.said()); await asyncio.sleep(0.01); w.cancel(); return await t.write()
        self.assertEqual(asyncio.run(go()), ("heard", "parakeet"))


if __name__ == "__main__": unittest.main()
