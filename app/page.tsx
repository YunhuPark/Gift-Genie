import GiftGenieHero from "@/components/GiftGenieHero";

// PUBLIC_DEMO=true opens the Gemini recommendation route to visitors with an IP
// throttle instead of the operator access code (see docs/PAID_AI.md).
export default function Home() {
  return <GiftGenieHero publicDemo={process.env.PUBLIC_DEMO === "true"} />;
}
