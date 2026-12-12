import React, { createContext, useContext, useEffect, useState, useRef, useCallback, useMemo } from 'react';
import { io, Socket } from 'socket.io-client';
import { SupportedLanguage, ChatMessage, ModerationWarning } from '../types';
import { setDynamicIceServers, validateServerUrl } from '../config/constants';
import { useAuth } from './AuthContext';
import { useSafety } from './SafetyContext';
import { SoundEffects } from '../utils/soundEffects';

interface MatchData {
  roomId: string;
  peerSocketId: string;
  peerName: string;
  isInitiator: boolean;
  language: SupportedLanguage;
}

interface SocketContextType {
  socket: Socket | null;
  isConnected: boolean;
  guestId: string;
  username: string;
  setUsername: (name: string) => void;
  selectedLanguage: SupportedLanguage;
  setSelectedLanguage: (lang: SupportedLanguage) => void;
  isSearching: boolean;
  isPartnerReconnecting: boolean;
  matchData: MatchData | null;
  messages: ChatMessage[];
  lastReaction: { emoji: string; id: string } | null;
  startSearch: () => void;
  cancelSearch: () => void;
  nextMatch: (requeue?: boolean) => void;
  endCall: () => void;
  sendMessage: (text: string) => void;
  sendReaction: (emoji: string) => void;
  reportCurrentPartner: (category: string, details?: string) => void;
  blockCurrentPartner: () => void;
  onlineStats: { activeSessionsCount: number; activeRoomsCount: number } | null;
  onlineCount: number;
  activeChattingCount: number;
  inQueueCount: number;
  serverUrl: string;
  setServerUrl: (url: string) => void;
  matchError: string | null;
  clearMatchError: () => void;
}

const SocketContext = createContext<SocketContextType | null>(null);

const GUEST_ID_KEY = 'vibeconnect_guest_id';
const USERNAME_KEY = 'vibeconnect_username';
const LANGUAGE_KEY = 'vibeconnect_pref_lang';
const SERVER_URL_KEY = 'vibeconnect_server_url';

export const SocketProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { token, isAuthenticated, logout } = useAuth();
  const { setWarning, blockUser } = useSafety();

  const [guestId] = useState<string>(() => {
    try {
      let id = sessionStorage.getItem(GUEST_ID_KEY);
      if (!id) {
        id = `guest_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 8)}`;
        sessionStorage.setItem(GUEST_ID_KEY, id);
      }
      return id;
    } catch {
      return `guest_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 8)}`;
    }
  });

  const [username, setUsernameState] = useState<string>(() => {
    try {
      return localStorage.getItem(USERNAME_KEY) || `Viber_${Math.floor(1000 + Math.random() * 9000)}`;
    } catch {
      return `Viber_${Math.floor(1000 + Math.random() * 9000)}`;
    }
  });

  const [selectedLanguage, setSelectedLanguageState] = useState<SupportedLanguage>(() => {
    try {
      return (localStorage.getItem(LANGUAGE_KEY) as SupportedLanguage) || 'telugu';
    } catch {
      return 'telugu';
    }
  });

  const [socket, setSocket] = useState<Socket | null>(null);
  const [isConnected, setIsConnected] = useState<boolean>(false);
  const [isSearching, setIsSearching] = useState<boolean>(false);
  const [isPartnerReconnecting, setIsPartnerReconnecting] = useState<boolean>(false);
  const [matchData, setMatchData] = useState<MatchData | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [lastReaction, setLastReaction] = useState<{ emoji: string; id: string } | null>(null);
  const [onlineStats, setOnlineStats] = useState<{ activeSessionsCount: number; activeRoomsCount: number } | null>(null);
  const [onlineCount, setOnlineCount] = useState<number>(1);
  const [activeChattingCount, setActiveChattingCount] = useState<number>(0);
  const [inQueueCount, setInQueueCount] = useState<number>(0);
  const [matchError, setMatchError] = useState<string | null>(null);

  const socketRef = useRef<Socket | null>(null);
  const prevSocketIdRef = useRef<string | undefined>(undefined);
  const usernameRef = useRef<string>(username);
  const selectedLanguageRef = useRef<SupportedLanguage>(selectedLanguage);
  const matchDataRef = useRef<MatchData | null>(matchData);

  useEffect(() => {
    usernameRef.current = username;
  }, [username]);

  useEffect(() => {
    selectedLanguageRef.current = selectedLanguage;
  }, [selectedLanguage]);

  useEffect(() => {
    matchDataRef.current = matchData;
  }, [matchData]);

  const setUsername = useCallback((name: string) => {
    usernameRef.current = name;
    setUsernameState(name);
    try {
      localStorage.setItem(USERNAME_KEY, name);
    } catch {}
  }, []);

  const setSelectedLanguage = useCallback((lang: SupportedLanguage) => {
    selectedLanguageRef.current = lang;
    setSelectedLanguageState(lang);
    try {
      localStorage.setItem(LANGUAGE_KEY, lang);
    } catch {}
  }, []);

  const [serverUrlState, setServerUrlState] = useState<string>(() => {
    try {
      const stored = validateServerUrl(localStorage.getItem(SERVER_URL_KEY) || '');
      return stored || (import.meta as any).env?.VITE_SERVER_URL || '';
    } catch {
      return (import.meta as any).env?.VITE_SERVER_URL || '';
    }
  });

  const setServerUrl = useCallback((url: string) => {
    const validated = validateServerUrl(url);
    setServerUrlState(validated);
    try {
      if (validated) {
        localStorage.setItem(SERVER_URL_KEY, validated);
      } else {
        localStorage.removeItem(SERVER_URL_KEY);
      }
    } catch {}
    window.location.reload();
  }, []);

  useEffect(() => {
    if (!isAuthenticated || !token) {
      socketRef.current = null;
      setSocket(null);
      setIsConnected(false);
      setIsSearching(false);
      setIsPartnerReconnecting(false);
      matchDataRef.current = null;
      setMatchData(null);
      return;
    }

    // Determine backend URL (custom configured URL, direct port 5001 in dev/local network, or origin in prod)
    const isLocal = window.location.hostname === 'localhost' ||
                    window.location.hostname === '127.0.0.1' ||
                    window.location.hostname.startsWith('192.168.') ||
                    window.location.hostname.startsWith('10.') ||
                    window.location.hostname.endsWith('.local');

    let customStoredUrl = '';
    try {
      customStoredUrl = validateServerUrl(localStorage.getItem(SERVER_URL_KEY) || '');
    } catch {}
    const resolvedServerUrl =
      customStoredUrl ||
      (isLocal && (window.location.port === '5173' || window.location.port === '4173')
        ? `http://${window.location.hostname}:5001`
        : (import.meta as any).env?.VITE_SERVER_URL || serverUrlState || window.location.origin);

    const socketInstance = io(resolvedServerUrl, {
      auth: { token },
      transports: ['websocket', 'polling'],
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
      timeout: 15000,
    });

    socketRef.current = socketInstance;
    setSocket(socketInstance);

    socketInstance.on('connect', () => {
      setIsConnected(true);
      socketInstance.emit('register', {
        guestId,
        username: usernameRef.current,
        language: selectedLanguageRef.current
      });
      if (socketInstance.id) {
        prevSocketIdRef.current = socketInstance.id;
      }
    });

    socketInstance.on('connect_error', (err: any) => {
      setIsConnected(false);
      if (err?.message === 'Please verify your email before logging in.') {
        logout();
      }
    });

    socketInstance.on('disconnect', (reason: string) => {
      setIsConnected(false);
      const isPermanent = reason === 'io client disconnect' || reason === 'io server disconnect';
      if (isPermanent) {
        setIsSearching(false);
        setIsPartnerReconnecting(false);
        matchDataRef.current = null;
        setMatchData(null);
      }
      setOnlineCount(1);
      setActiveChattingCount(0);
      setInQueueCount(0);
    });

    socketInstance.on('user_count_update', (data: {
      totalOnline?: number;
      activeChatting?: number;
      activeRooms?: number;
      inQueue?: number;
    }) => {
      if (typeof data.totalOnline === 'number') {
        setOnlineCount(Math.max(1, data.totalOnline));
      }
      if (typeof data.activeChatting === 'number') {
        setActiveChattingCount(data.activeChatting);
      }
      if (typeof data.inQueue === 'number') {
        setInQueueCount(data.inQueue);
      }
    });

    socketInstance.on('reconnect', () => {
      setIsConnected(true);
      socketInstance.emit('register', {
        guestId,
        username: usernameRef.current,
        language: selectedLanguageRef.current
      });
    });

    socketInstance.on('queue_joined', (data: { language: SupportedLanguage }) => {
      setIsSearching(true);
      console.log(`[Socket] In strict queue for ${data.language}`);
    });

    socketInstance.on('queue_left', () => {
      setIsSearching(false);
    });

    socketInstance.on('matched', (data: MatchData) => {
      console.log('[Socket] Matched with stranger:', data);
      matchDataRef.current = data;
      setIsSearching(false);
      setIsPartnerReconnecting(false);
      setMatchData(data);
      setMessages([]);
      SoundEffects.playMatchSound();
    });

    socketInstance.on('room_restored', (data: MatchData) => {
      const oldId = prevSocketIdRef.current;
      const newId = socketInstance.id;
      if (oldId && newId && oldId !== newId) {
        setMessages(prev => prev.map(m => (m.senderId === oldId ? { ...m, senderId: newId } : m)));
        prevSocketIdRef.current = newId;
      }
      matchDataRef.current = data;
      setIsSearching(false);
      setIsPartnerReconnecting(false);
      setMatchData(data);
    });

    socketInstance.on('partner_reconnecting', () => {
      setIsPartnerReconnecting(true);
    });

    socketInstance.on('partner_reconnected', (data: { roomId: string; peerSocketId: string }) => {
      setIsPartnerReconnecting(false);
      setMatchData(prev => {
        if (!prev || prev.roomId !== data.roomId) return prev;
        const oldPeerId = prev.peerSocketId;
        if (oldPeerId !== data.peerSocketId) {
          setMessages(msgs =>
            msgs.map(m => (m.senderId === oldPeerId ? { ...m, senderId: data.peerSocketId } : m))
          );
        }
        const updated = { ...prev, peerSocketId: data.peerSocketId };
        matchDataRef.current = updated;
        return updated;
      });
    });

    socketInstance.on('partner_disconnected', (data: { roomId: string; reason: string }) => {
      // Ignore stale disconnect notifications from an already-closed room
      if (data?.roomId && matchDataRef.current && matchDataRef.current.roomId !== data.roomId) {
        return;
      }
      console.log('[Socket] Partner disconnected:', data?.reason);
      SoundEffects.playSkipSound();
      setIsPartnerReconnecting(false);
      setIsSearching(false);
      matchDataRef.current = null;
      setMatchData(null);
    });

    socketInstance.on('chat_message', (msg: ChatMessage) => {
      setMessages(prev => [...prev.slice(-199), msg]);
      if (msg.senderId !== socketInstance.id) {
        SoundEffects.playMessageSound();
      }
    });

    socketInstance.on('receive_reaction', (data: { emoji: string; from: string }) => {
      setLastReaction({ emoji: data.emoji, id: `${Date.now()}_${Math.random()}` });
      SoundEffects.playReactionSound();
    });

    socketInstance.on('moderation_warning', (warning: ModerationWarning) => {
      setWarning(warning);
    });

    socketInstance.on('match_error', (data: { message: string }) => {
      setIsSearching(false);
      setMatchError(data?.message || 'Unable to join matchmaking queue right now.');
    });

    // Fetch initial stats and ICE/TURN configuration silently from configured backend
    const controller = new AbortController();
    const apiBase = resolvedServerUrl === window.location.origin ? '' : resolvedServerUrl;
    fetch(`${apiBase}/api/ice-servers`, { signal: controller.signal })
      .then(res => (res.ok ? res.json() : null))
      .then(data => {
        if (Array.isArray(data?.iceServers)) {
          setDynamicIceServers(data.iceServers);
        }
      })
      .catch(() => {});

    fetch(`${apiBase}/api/stats`, { signal: controller.signal })
      .then(res => (res.ok ? res.json() : null))
      .then(data => {
        if (data?.stats) {
          setOnlineStats(data.stats);
          if (typeof data.stats.totalOnline === 'number') {
            setOnlineCount(Math.max(1, data.stats.totalOnline));
          }
          if (typeof data.stats.activeChatting === 'number') {
            setActiveChattingCount(data.stats.activeChatting);
          }
          if (typeof data.stats.inQueue === 'number') {
            setInQueueCount(data.stats.inQueue);
          }
        }
      })
      .catch(() => {});

    return () => {
      controller.abort();
      socketInstance.disconnect();
    };
  }, [guestId, serverUrlState, token, isAuthenticated, logout]);

  const startSearch = useCallback(() => {
    setMatchData(null);
    setMessages([]);
    setIsSearching(true);

    if (socketRef.current) {
      if (!socketRef.current.connected) {
        socketRef.current.connect();
      }
      socketRef.current.emit('join_queue', {
        guestId,
        username: usernameRef.current,
        language: selectedLanguageRef.current,
      });
    }
  }, [guestId]);

  const cancelSearch = useCallback(() => {
    setIsSearching(false);
    if (socketRef.current && socketRef.current.connected) {
      socketRef.current.emit('leave_queue');
    }
  }, []);

  const nextMatch = useCallback((requeue: boolean = true) => {
    SoundEffects.playSkipSound();
    const roomId = matchDataRef.current?.roomId;
    matchDataRef.current = null;
    setMatchData(null);
    setMessages([]);

    if (requeue) {
      setIsSearching(true);
    }
    if (socketRef.current && socketRef.current.connected) {
      socketRef.current.emit('next_partner', {
        roomId,
        requeue,
        guestId,
        username: usernameRef.current,
        language: selectedLanguageRef.current
      });
    } else if (requeue) {
      startSearch();
    }
  }, [guestId, startSearch]);

  const endCall = useCallback(() => {
    SoundEffects.playSkipSound();
    const roomId = matchDataRef.current?.roomId;
    matchDataRef.current = null;
    setMatchData(null);
    setIsSearching(false);
    setIsPartnerReconnecting(false);
    setMessages([]);
    if (socketRef.current && socketRef.current.connected) {
      socketRef.current.emit('end_call', { roomId });
      socketRef.current.emit('leave_queue');
    }
  }, []);

  const sendMessage = useCallback((text: string) => {
    if (!text.trim()) return;

    const currentMatch = matchDataRef.current;
    if (!socketRef.current || !socketRef.current.connected || !currentMatch) return;
    socketRef.current.emit('chat_message', {
      roomId: currentMatch.roomId,
      text: text.trim()
    });
  }, []);

  const sendReaction = useCallback((emoji: string) => {
    setLastReaction({ emoji, id: `${Date.now()}_self` });
    SoundEffects.playReactionSound();
    const currentMatch = matchDataRef.current;
    if (socketRef.current && currentMatch) {
      socketRef.current.emit('send_reaction', {
        roomId: currentMatch.roomId,
        emoji
      });
    }
  }, []);

  const reportCurrentPartner = useCallback((category: string, details?: string) => {
    const currentMatch = matchDataRef.current;
    if (!socketRef.current || !currentMatch) return;
    socketRef.current.emit('report_user', {
      reportedSocketId: currentMatch.peerSocketId,
      category,
      details,
      language: selectedLanguageRef.current
    });
    blockUser(currentMatch.peerSocketId);
    nextMatch(true);
  }, [blockUser, nextMatch]);

  const blockCurrentPartner = useCallback(() => {
    const currentMatch = matchDataRef.current;
    if (!socketRef.current || !currentMatch) return;
    blockUser(currentMatch.peerSocketId);
    socketRef.current.emit('block_user', {
      blockedSocketId: currentMatch.peerSocketId
    });
    nextMatch(true);
  }, [blockUser, nextMatch]);

  const clearMatchError = useCallback(() => {
    setMatchError(null);
  }, []);

  const contextValue = useMemo<SocketContextType>(() => ({
    socket,
    isConnected,
    guestId,
    username,
    setUsername,
    selectedLanguage,
    setSelectedLanguage,
    isSearching,
    isPartnerReconnecting,
    matchData,
    messages,
    lastReaction,
    startSearch,
    cancelSearch,
    nextMatch,
    endCall,
    sendMessage,
    sendReaction,
    reportCurrentPartner,
    blockCurrentPartner,
    onlineStats,
    onlineCount,
    activeChattingCount,
    inQueueCount,
    serverUrl: serverUrlState,
    setServerUrl,
    matchError,
    clearMatchError
  }), [
    socket,
    isConnected,
    guestId,
    username,
    selectedLanguage,
    isSearching,
    isPartnerReconnecting,
    matchData,
    messages,
    lastReaction,
    startSearch,
    cancelSearch,
    nextMatch,
    endCall,
    sendMessage,
    sendReaction,
    reportCurrentPartner,
    blockCurrentPartner,
    onlineStats,
    onlineCount,
    activeChattingCount,
    inQueueCount,
    serverUrlState,
    setUsername,
    setSelectedLanguage,
    setServerUrl,
    matchError,
    clearMatchError
  ]);

  return (
    <SocketContext.Provider value={contextValue}>
      {children}
    </SocketContext.Provider>
  );
};

export const useSocket = () => {
  const context = useContext(SocketContext);
  if (!context) {
    throw new Error('useSocket must be used within a SocketProvider');
  }
  return context;
};
