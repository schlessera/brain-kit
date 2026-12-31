import { expect, type TestContext } from "vitest";
import { createBrainUiRoot } from "../../src/root.js";
import { ChatPage } from "../../src/components/chat/chat-page.js";
import { mount } from "./harness.js";
import { installFaultNetwork } from "./offline/fault-network.js";

export function microphone(ctx: TestContext) {
  const audio = new AudioContext(),
    oscillator = audio.createOscillator(),
    destination = audio.createMediaStreamDestination();
  oscillator.connect(destination);
  oscillator.start();
  void audio.resume();
  const media = navigator.mediaDevices,
    descriptor = Object.getOwnPropertyDescriptor(media, "getUserMedia"),
    streams: MediaStream[] = [];
  Object.defineProperty(media, "getUserMedia", {
    configurable: true,
    writable: true,
    value: async () => {
      const stream = destination.stream.clone();
      streams.push(stream);
      return stream;
    },
  });
  ctx.onTestFinished(() => {
    if (descriptor) Object.defineProperty(media, "getUserMedia", descriptor);
    else Reflect.deleteProperty(media, "getUserMedia");
    oscillator.stop();
    streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
    void audio.close();
  });
}
export async function view(ctx: TestContext, sessionId: string | null, ownerId?: string) {
  const network = installFaultNetwork({
    routes: (url) =>
      url.pathname.endsWith("/sessions") ? Response.json({ sessions: [] }) : undefined,
    onOpen(socket) {
      socket.deliver({
        type: "server_hello",
        protocolRev: 5,
        principalKey: "odysseus",
        capabilities: {
          liveConversation: true,
          conversationPause: true,
          sessionDialogue: true,
        },
      });
    },
  });
  const ui = createBrainUiRoot({ storage: null, request: network.request });
  if (sessionId && ownerId) ui.stores.chat.getState().setHistoryOwner(sessionId, ownerId);
  ui.stores.chat.getState().setActiveSession(sessionId);
  const {
    host: element,
    render,
    unmount,
  } = mount({
    root: ui,
    style: "position:fixed;inset:0;width:390px;height:700px",
  });
  render(<ChatPage />);
  const release = ui.connection.connect();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    unmount();
    release();
    ui.dispose();
    network.restore();
    element.remove();
    localStorage.removeItem("brain-ui:notice-client");
  };
  ctx.onTestFinished(close);
  await expect.poll(() => ui.stores.connection.getState().wsStatus).toBe("connected");
  return { ui, network, element, close, socket: network.socket()! };
}
