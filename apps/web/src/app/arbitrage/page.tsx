import type { Metadata } from "next";
import { ArbitrageLab } from "@/components/arbitrage-lab";

export const metadata: Metadata = { title: "Arbitrage Lab — newBeing" };

export default function ArbitragePage(): React.JSX.Element {
  return <ArbitrageLab />;
}
