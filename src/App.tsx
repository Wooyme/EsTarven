export default function App() {
  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 p-8 font-sans">
      <div className="max-w-3xl mx-auto border border-slate-800 bg-slate-900/70 rounded-md p-6">
        <h1 className="text-xl font-semibold text-amber-400">
          Tarven — DeepSeek Harness (DSH) Narrative Plugin v3
        </h1>
        <p className="mt-2 text-sm text-slate-300">
          Tarven runs natively inside the DeepSeek Harness WebUI via DSH Client Slots (
          <code className="text-amber-300">conversation.chat.assistant-actions</code>,{' '}
          <code className="text-amber-300">conversation.input.dock</code>,{' '}
          <code className="text-amber-300">conversation.session.header.utilities</code>, and{' '}
          <code className="text-amber-300">conversation.view</code>).
        </p>
      </div>
    </div>
  );
}
