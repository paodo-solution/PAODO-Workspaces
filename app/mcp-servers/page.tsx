import TopBar from "@/components/layout/TopBar";

export default function McpServersPage() {
  return (
    <div className="flex flex-col h-screen">
      <TopBar />
      <main className="flex-1 min-h-0 grid place-items-center bg-bg text-text-2">
        <h2 className="m-0 text-lg text-text font-semibold">No MCP servers yet</h2>
      </main>
    </div>
  );
}
