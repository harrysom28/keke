import { PusherEvent } from "@pusher/pusher-websocket-react-native";
import { useContext, useEffect, useRef } from "react";

import { AppContext } from "@/app/context";
import { pusherManager } from "@/utils/pusherManager";

interface Props {
  channel: string;
  visible?: boolean;
  onEvent: (event: PusherEvent) => void;
}

/**
 * Listen to every event on a Pusher channel while `visible`.
 *
 * Goes through pusherManager so several screens can share a channel, and so the subscription is
 * restored whenever the channel, `visible` or the connection changes.
 */
export default function usePusherChannel({ channel, visible = true, onEvent }: Props) {
  const { pusherReady } = useContext(AppContext);
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  // Only once Pusher is ready (init + connect done): subscribing earlier crashes the native module.
  const active = visible && !!pusherReady && !!channel;
  useEffect(() => {
    if (!active) return;
    return pusherManager.subscribeAll(channel, (event) => onEventRef.current(event));
  }, [active, channel]);
}
