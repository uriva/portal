import {
  decrypt,
  encrypt,
  getPublicKey,
  PrivateKey,
  PublicKey,
  sign,
  verify,
} from "../../common/src/crypto.ts";

import { ServerRegularMessage } from "../../common/src/types.ts";
import { types } from "../../common/src/index.ts";

export interface IncomingMessage {
  from: PublicKey;
  payload: types.ClientMessage;
}

export interface ConnectOptions {
  privateKey: PrivateKey;
  hubUrl?: string;
  onMessage: (message: IncomingMessage) => void;
  onClose: () => void;
  reconnect?: boolean;
  maxReconnectDelayMs?: number;
}

interface ClientToLib {
  to: PublicKey;
  payload: types.ClientMessage;
}

const MAX_MESSAGE_AGE_MS = 5 * 60 * 1000;

export const signableString = (
  encryptedPayload: string,
  to: PublicKey,
  timestamp: number,
): string => `portal.msg.v1\0${encryptedPayload}\0${to}\0${timestamp}`;

const signEncryptedMessage =
  (privateKey: PrivateKey, from: PublicKey, to: PublicKey) =>
  (encryptedStr: string): ServerRegularMessage => {
    const timestamp = Date.now();
    return {
      type: "message",
      payload: {
        to,
        from,
        payload: encryptedStr,
        timestamp,
        certificate: sign(
          privateKey,
          signableString(encryptedStr, to, timestamp),
        ),
      },
    };
  };

const encryptAndSign =
  (from: PublicKey, privateKey: PrivateKey) =>
  ({ payload, to }: ClientToLib): Promise<ServerRegularMessage> =>
    encrypt(privateKey, to, JSON.stringify(payload)).then(
      signEncryptedMessage(privateKey, from, to),
    );

const DEFAULT_HUB_URL = "wss://portal.uriv.me/";
const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000;
const INITIAL_RECONNECT_DELAY_MS = 500;

const connectOnce = ({
  privateKey,
  hubUrl,
  onMessage,
  onClose,
}: {
  privateKey: PrivateKey;
  hubUrl: string;
  onMessage: (message: IncomingMessage) => void;
  onClose: () => void;
}): Promise<{
  send: (message: ClientToLib) => void;
  close: () => void;
}> =>
  new Promise((resolve, reject) => {
    const myPublicKey = getPublicKey(privateKey);
    let challenged = false;
    const socket = new WebSocket(hubUrl);
    const sendThruSocket = (message: types.ClientLibToServer) =>
      socket.send(JSON.stringify(message));
    socket.onopen = () => {
      console.debug("socket opened");
    };
    socket.onerror = () => {
      reject("could not open connection");
    };
    socket.onclose = () => onClose();
    socket.onmessage = async (event: MessageEvent) => {
      const message: types.ServerMessage = JSON.parse(String(event.data));
      if (message.type === "validated") {
        console.debug("socket validated");
        resolve({
          close: () => socket.close(),
          send: (message) =>
            encryptAndSign(myPublicKey, privateKey)(message).then(
              sendThruSocket,
            ),
        });
      }
      if (message.type === "challenge") {
        if (challenged) return;
        const { challenge } = message.payload;
        if (
          typeof challenge !== "string" ||
          !/^[A-Za-z0-9_-]{16,128}$/.test(challenge)
        ) {
          console.error("ignoring invalid auth challenge");
          return;
        }
        challenged = true;
        console.debug("got challenge");
        sendThruSocket({
          type: "id",
          payload: {
            publicKey: myPublicKey,
            certificate: sign(privateKey, challenge),
          },
        });
      }
      if (message.type === "message") {
        const { payload, certificate, from, timestamp } = message.payload;
        if (
          !verify(
            from,
            certificate,
            signableString(payload, myPublicKey, timestamp),
          )
        ) {
          console.error("ignoring a message with bad certificate");
          return;
        }
        const age = Date.now() - timestamp;
        if (age < 0 || age > MAX_MESSAGE_AGE_MS) {
          console.error(
            `ignoring a message with stale timestamp (age: ${age}ms)`,
          );
          return;
        }
        try {
          const decrypted = await decrypt(privateKey, from, payload);
          onMessage({
            payload: JSON.parse(decrypted),
            from,
          });
        } catch (err) {
          console.error("ignoring a message that failed decryption", err);
        }
      }
    };
  });

export const connect = ({
  privateKey,
  hubUrl = DEFAULT_HUB_URL,
  onMessage,
  onClose,
  reconnect = true,
  maxReconnectDelayMs = DEFAULT_MAX_RECONNECT_DELAY_MS,
}: ConnectOptions): Promise<{
  send: (message: ClientToLib) => void;
  close: () => void;
}> => {
  if (!reconnect) {
    return connectOnce({ privateKey, hubUrl, onMessage, onClose });
  }

  let currentConnection: { send: (m: ClientToLib) => void; close: () => void } | null = null;
  let closed = false;
  let reconnectDelay = INITIAL_RECONNECT_DELAY_MS;

  const doConnect = (): Promise<void> =>
    connectOnce({
      privateKey,
      hubUrl,
      onMessage,
      onClose: () => {
        currentConnection = null;
        if (closed) {
          onClose();
          return;
        }
        console.debug(`connection lost, reconnecting in ${reconnectDelay}ms`);
        setTimeout(() => {
          if (closed) return;
          doConnect().catch(() => {
            // retry is handled inside doConnect via the onClose cycle
          });
        }, reconnectDelay);
        reconnectDelay = Math.min(reconnectDelay * 2, maxReconnectDelayMs);
      },
    }).then((conn) => {
      currentConnection = conn;
      reconnectDelay = INITIAL_RECONNECT_DELAY_MS;
    }).catch((err) => {
      if (closed) return;
      console.debug(`connection failed: ${err}, retrying in ${reconnectDelay}ms`);
      return new Promise<void>((resolve) => {
        setTimeout(() => {
          if (closed) { resolve(); return; }
          reconnectDelay = Math.min(reconnectDelay * 2, maxReconnectDelayMs);
          doConnect().then(resolve).catch(resolve);
        }, reconnectDelay);
      });
    });

  return new Promise((resolve) => {
    doConnect().then(() => {
      resolve({
        send: (message: ClientToLib) => {
          if (!currentConnection) {
            throw new Error("not connected");
          }
          currentConnection.send(message);
        },
        close: () => {
          closed = true;
          if (currentConnection) {
            currentConnection.close();
          } else {
            onClose();
          }
        },
      });
    });
  });
};
