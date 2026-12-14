/** Runs one benchmark off the main thread so the page stays responsive and UI work does not disturb timing. */
import { runBenchmark, type BenchConfig } from './runner'

self.onmessage = async (ev: MessageEvent<BenchConfig>) => {
  try {
    self.postMessage({ ok: true, out: await runBenchmark(ev.data) })
  } catch (err) {
    self.postMessage({ ok: false, error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) })
  }
}
