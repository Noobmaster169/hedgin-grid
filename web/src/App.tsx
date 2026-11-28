import { useState } from "react";
import { Chart } from "./components/Chart";
import { previewLines } from "./lib/gridLines";

// temporary harness (Task 6): the real layout lands in Tasks 7–9
export default function App() {
  const [r, setR] = useState({ lower: 120, upper: 140 });
  return (
    <div className="h-dvh bg-background">
      <Chart symbol="SOL" precision={2} lines={previewLines(r.lower, r.upper, 10)} markers={[]} handles={{ ...r, onChange: (lower, upper) => setR({ lower, upper }) }} />
    </div>
  );
}
