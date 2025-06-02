'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
// import { useRouter } from 'next/navigation'; // Removed unused import
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { AlertTriangle, WifiOff, RefreshCw, Loader2 } from 'lucide-react';
import { Mic, MicOff, Volume2, VolumeX } from 'lucide-react';
import { Progress } from '@/components/ui/progress';
import { useAudioStream, MicrophonePermissionError, MicrophoneNotFoundError } from '../hooks/useAudioStream';
import type { UseGenkitRealtimeReturn } from '../hooks/useGenkitRealtime';
import AudioVisualization from './AudioVisualization';
import TranscriptDisplay from './TranscriptDisplay';
import InterviewControls from './InterviewControls';
import SessionStatus from './SessionStatus';
import type { RealtimeInputSchema } from '@/src/genkit/schemas/types'; // Removed GenkitSessionConfig
import { z } from 'zod';
import type { ExtendedSessionConfig } from '../page'; // Import ExtendedSessionConfig
import { AudioProcessor } from '@/lib/audio-processing';

// Alias SessionConfig to ExtendedSessionConfig
type SessionConfig = ExtendedSessionConfig;

interface LiveInterviewProps {
  sessionConfig: SessionConfig;
  realtimeHook: UseGenkitRealtimeReturn;
  onEnd: () => void;
  reconnectAttempt?: { current: number; max: number } | null;
  isConnectionPending?: boolean;
}

export function LiveInterview({ sessionConfig, realtimeHook, onEnd, reconnectAttempt, isConnectionPending }: LiveInterviewProps) {
  // const router = useRouter(); // Removed unused variable
  const {
    status,
    isConnected,
    error,
    transcript,
    aiAudioQueue,
    disconnect,
    sendData,
  } = realtimeHook;

  // Audio stream management
  const audioStream = useAudioStream({
    sampleRate: 16000,
    channelCount: 1,
  });
  
  // Initialize audio processor
  const audioProcessorRef = useRef<AudioProcessor | null>(null);
  
  useEffect(() => {
    if (typeof window !== 'undefined') {
      audioProcessorRef.current = new AudioProcessor();
    }
  }, []);
  
  // Handle microphone when interview starts
  useEffect(() => {
    // When we reach the interview stage after mic check, start the audio stream
    const initializeMicrophone = async () => {
      // Since mic check already handled permissions, we just need to start the stream
      if (audioStream.hasPermission === true && !audioStream.isActive) {
        console.log('[LiveInterview] Starting audio stream after mic check...');
        await audioStream.startStream();
      }
      // If somehow we don't have permission (edge case), show error
      else if (audioStream.hasPermission === false || audioStream.hasPermission === null) {
        console.warn('[LiveInterview] Microphone permission issue:', audioStream.error || 'Permission not granted');
      }
    };

    // Initialize microphone when component mounts
    initializeMicrophone();
  }, [audioStream.hasPermission, audioStream.isActive, audioStream.startStream, audioStream.error, audioStream]);

  // Audio playback
  const audioContextRef = useRef<AudioContext | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [speakerMuted, setSpeakerMuted] = useState(false);

  // Send audio data periodically
  useEffect(() => {
    // Add detailed logging before the guard
    console.log(`[LiveInterview] sendData useEffect: status=${status}, isConnected=${isConnected}, isActive=${audioStream.isActive}`);

    if ((status !== 'streaming' && status !== 'connected') || !audioStream.isActive || !audioProcessorRef.current) {
      console.warn(`[LiveInterview] sendData bypassed: status is not 'streaming' or 'connected', or audio is not active, or AudioProcessor not ready. Current status: ${status}.`);
      return;
    }

    const interval = setInterval(async () => {
      const audioBuffer = audioStream.getAudioBuffer();
      if (audioBuffer && audioBuffer.byteLength > 0 && audioProcessorRef.current) {
        try {
          // Create a blob from the raw audio buffer
          const audioBlob = new Blob([audioBuffer], { type: 'audio/webm' });
          
          // Process audio to 16kHz PCM using the AudioProcessor
          const processedPCM = await audioProcessorRef.current.processAudioForLiveAPI(audioBlob);
          
          // Convert processed PCM to base64
          const base64Audio = audioProcessorRef.current.arrayBufferToBase64(processedPCM);
          
          console.log(`[LiveInterview] Sending processed audio: original=${audioBuffer.byteLength}bytes, processed=${processedPCM.byteLength}bytes`);
          
          sendData({
            sessionId: sessionConfig.sessionId || `session_${Date.now()}`,
            userId: sessionConfig.userId,
            jobRole: sessionConfig.jobRole,
            interviewType: sessionConfig.interviewType === 'Behavioral' ? 'Behavioral' :
                          sessionConfig.interviewType === 'Technical' ? 'Technical' :
                          sessionConfig.interviewType === 'General' ? 'General' : 'General', // Changed 'situational' to 'General'
            difficulty: 'mid',
            systemInstruction: `You are an interviewer conducting a ${sessionConfig.interviewType} interview for a ${sessionConfig.jobRole} position.`,
            audioChunk: base64Audio,
          } satisfies z.infer<typeof RealtimeInputSchema>);
        } catch (error) {
          console.error('[LiveInterview] Failed to process audio:', error);
        }
      }
    }, 100); // Send every 100ms

    return () => clearInterval(interval);
  }, [status, audioStream.isActive, audioStream.getAudioBuffer, sendData, sessionConfig, isConnected, audioStream]);

  // Play AI audio responses
  const playNextChunk = useCallback(async () => {
    if (aiAudioQueue.length === 0 || speakerMuted || !audioProcessorRef.current) {
      setIsPlaying(false);
      return;
    }

    setIsPlaying(true);
    const base64Audio = aiAudioQueue[0];
    
    try {
      // Decode base64 to ArrayBuffer (this is PCM data from Gemini Live API)
      const pcmData = audioProcessorRef.current.base64ToArrayBuffer(base64Audio);
      
      // Process PCM audio from Live API (24kHz) to playable format
      const audioBuffer = await audioProcessorRef.current.processAudioFromLiveAPI(pcmData);
      
      // Create audio context if needed
      if (!audioContextRef.current) {
        audioContextRef.current = new AudioContext();
      }
      
      console.log(`[LiveInterview] Playing AI audio: ${pcmData.byteLength} bytes PCM -> ${audioBuffer.duration.toFixed(2)}s`);
      
      // Create and play audio source
      const source = audioContextRef.current.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(audioContextRef.current.destination);
      
      source.onended = () => {
        // Remove played chunk and play next
        aiAudioQueue.shift();
        playNextChunk();
      };
      
      source.start();
    } catch (err) {
      console.error('[LiveInterview] Failed to play AI audio:', err);
      // Remove the problematic chunk and try next
      aiAudioQueue.shift();
      setIsPlaying(false);
      // Try to play next chunk after error
      if (aiAudioQueue.length > 0) {
        setTimeout(() => playNextChunk(), 100);
      }
    }
  }, [aiAudioQueue, speakerMuted]);

  // Trigger audio playback when new chunks arrive
  useEffect(() => {
    if (aiAudioQueue.length > 0 && !isPlaying) {
      playNextChunk();
    }
  }, [aiAudioQueue, isPlaying, playNextChunk]);

  // Handle interview end
  const handleEnd = () => {
    audioStream.stopStream();
    disconnect();
    onEnd();
  };

  // Handle interrupt
  const handleInterrupt = () => {
    // Only send interrupt if we're actively streaming
    if (status !== 'streaming') {
      console.warn(`[LiveInterview] Interrupt bypassed: Not in 'streaming' status. Current status: ${status}.`);
      return;
    }
    
    sendData({
      sessionId: sessionConfig.sessionId || `session_${Date.now()}`,
      userId: sessionConfig.userId,
      jobRole: sessionConfig.jobRole,
      interviewType: sessionConfig.interviewType === 'Behavioral' ? 'Behavioral' :
                    sessionConfig.interviewType === 'Technical' ? 'Technical' :
                    sessionConfig.interviewType === 'General' ? 'General' : 'General', // Changed 'situational' to 'General'
      difficulty: 'mid',
      systemInstruction: `You are an interviewer conducting a ${sessionConfig.interviewType} interview for a ${sessionConfig.jobRole} position.`,
      controlMessage: { type: 'interrupt' },
    } satisfies z.infer<typeof RealtimeInputSchema>);
    
    // Stop current audio playback
    if (audioContextRef.current) {
      audioContextRef.current.close();
      audioContextRef.current = null;
    }
    setIsPlaying(false);
  };

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      audioStream.stopStream();
      if (audioContextRef.current) {
        audioContextRef.current.close();
      }
    };
  }, [audioStream]);

  // Add router navigation guard
  // useEffect(() => { // Removed commented-out useEffect
  //   const handleRouteChange = (url: string) => {
  //     if (isConnected && status === 'streaming') {
  //       const confirmLeave = window.confirm(
  //         'Are you sure you want to leave? Your interview session will be terminated.'
  //       );
  //       if (!confirmLeave) {
  //         // Prevent navigation by throwing an error
  //         throw new Error('Navigation cancelled by user');
  //       }
  //     }
  //   };

  //   // Next.js 13+ doesn't have router events, so we rely on beforeunload
  //   // The hook already handles beforeunload, this is just for documentation
    
  //   return () => {
  //     // Cleanup handled by the hook
  //   };
  // }, [isConnected, status]); // Removed commented-out useEffect

  return (
    <div className="space-y-6">
      {/* Session Info */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <CardTitle className="text-xl">
              {sessionConfig.interviewType.charAt(0).toUpperCase() + sessionConfig.interviewType.slice(1)} Interview
            </CardTitle>
            <Badge variant={isConnected ? 'default' : 'secondary'}>
              {sessionConfig.jobRole}
            </Badge>
          </div>
        </CardHeader>
      </Card>

      {/* Session Status */}
      <div className="flex items-center justify-between">
        <SessionStatus status={status} error={error} />
        
        {/* Microphone Status Indicator */}
        {audioStream.isActive && (
          <Badge 
            variant={audioStream.isMuted ? "secondary" : "default"} 
            className="gap-1.5 animate-in fade-in duration-300"
          >
            {audioStream.isMuted ? (
              <MicOff className="h-3 w-3" />
            ) : (
              <Mic className="h-3 w-3 text-red-500 animate-pulse" />
            )}
            <span className="text-xs">
              {audioStream.isMuted ? "Muted" : "Recording"}
            </span>
          </Badge>
        )}
        
        {/* Checking Permission Indicator */}
        {audioStream.isCheckingPermission && (
          <Badge variant="secondary" className="gap-1.5">
            <Loader2 className="h-3 w-3 animate-spin" />
            <span className="text-xs">Checking microphone...</span>
          </Badge>
        )}
      </div>
      
      {/* Error Display */}
      {error && status === 'error' && (
        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>
            {error.code === 'API_KEY_ERROR' ? 'Configuration Error' :
             error.code === 'CONNECTION_TIMEOUT' ? 'Connection Timeout' :
             error.code === 'CONNECTION_ERROR' ? 'Connection Failed' :
             error.code === 'STREAM_ERROR' ? 'Stream Interrupted' :
             'Connection Error'}
          </AlertTitle>
          <AlertDescription className="space-y-2">
            <p>{error.message}</p>
            {error.code === 'API_KEY_ERROR' && (
              <p className="text-sm font-medium mt-2">
                Please contact support if this persists.
              </p>
            )}
            {error.code === 'CONNECTION_TIMEOUT' && (
              <p className="text-sm font-medium mt-2">
                Check your internet connection and try again.
              </p>
            )}
            {(error.code === 'CONNECTION_ERROR' || error.code === 'STREAM_ERROR') && (
              <p className="text-sm font-medium mt-2">
                Please check your internet connection.
              </p>
            )}
            <div className="flex gap-2 mt-3">
              {error.retryable !== false && (
                <Button size="sm" variant="outline" onClick={onEnd}>
                  Try Different Settings
                </Button>
              )}
              <Button size="sm" onClick={() => window.location.reload()}>
                <RefreshCw className="h-3 w-3 mr-2" />
                Refresh Page
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}
      
      {/* Connection Pending */}
      {isConnectionPending && (
        <Card className="border-blue-200 bg-blue-50">
          <CardContent className="pt-6">
            <div className="flex items-center justify-center gap-2 text-blue-700">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span className="text-sm">Establishing connection...</span>
            </div>
          </CardContent>
        </Card>
      )}
      
      {/* Reconnection Progress */}
      {reconnectAttempt && (
        <Card className="border-yellow-200 bg-yellow-50">
          <CardHeader>
            <CardTitle className="text-yellow-800 flex items-center gap-2">
              <RefreshCw className="h-5 w-5 animate-spin" />
              Reconnecting...
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-yellow-700 mb-3">
              Connection lost. Attempting to reconnect...
            </p>
            <div className="space-y-2">
              <div className="flex items-center justify-between text-sm">
                <span>Attempt {reconnectAttempt.current} of {reconnectAttempt.max}</span>
                <span className="text-yellow-600">
                  {Math.round((reconnectAttempt.current / reconnectAttempt.max) * 100)}%
                </span>
              </div>
              <Progress 
                value={(reconnectAttempt.current / reconnectAttempt.max) * 100} 
                className="h-2"
              />
            </div>
          </CardContent>
        </Card>
      )}
      
      {/* Connection Lost Error */}
      {status === 'disconnected' && !reconnectAttempt && error?.code === 'MAX_RECONNECT_ATTEMPTS' && (
        <Alert variant="destructive">
          <WifiOff className="h-4 w-4" />
          <AlertTitle>Connection Lost</AlertTitle>
          <AlertDescription>
            Unable to reconnect to the interview session. Please check your internet connection and try again.
          </AlertDescription>
        </Alert>
      )}
      
      {/* Microphone Permission Error */}
      {audioStream.error && audioStream.error instanceof MicrophonePermissionError && (
        <Card className="border-orange-200 bg-orange-50">
          <CardHeader>
            <CardTitle className="text-orange-800 flex items-center gap-2">
              <Mic className="h-5 w-5" />
              Microphone Permission Required
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-orange-700 mb-4">
              {audioStream.error.message}
            </p>
            <Button 
              onClick={() => audioStream.requestPermission()}
              disabled={audioStream.isCheckingPermission}
            >
              {audioStream.isCheckingPermission ? 'Checking...' : 'Grant Microphone Access'}
            </Button>
          </CardContent>
        </Card>
      )}
      
      {/* Microphone Not Found Error */}
      {audioStream.error && audioStream.error instanceof MicrophoneNotFoundError && (
        <Alert variant="destructive">
          <AlertTriangle className="h-4 w-4" />
          <AlertTitle>No Microphone Detected</AlertTitle>
          <AlertDescription>
            {audioStream.error.message}
          </AlertDescription>
        </Alert>
      )}

      {/* Audio Controls */}
      <Card>
        <CardContent className="pt-6">
          <div className="flex items-center justify-center gap-4">
            <Button
              variant={audioStream.isMuted ? 'secondary' : 'default'}
              size="icon"
              onClick={() => audioStream.setIsMuted(!audioStream.isMuted)}
              disabled={!audioStream.isActive || !isConnected}
            >
              {audioStream.isMuted ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
            </Button>
            
            <AudioVisualization 
              audioLevel={audioStream.audioLevel}
              isActive={audioStream.isActive}
            />
            
            <Button
              variant={speakerMuted ? 'secondary' : 'default'}
              size="icon"
              onClick={() => setSpeakerMuted(!speakerMuted)}
            >
              {speakerMuted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Transcript */}
      <TranscriptDisplay entries={transcript} /> {/* Changed prop name to entries */}

      {/* Controls */}
      <InterviewControls
        onEnd={handleEnd}
        onInterrupt={handleInterrupt}
        isConnected={isConnected}
        isReconnecting={!!reconnectAttempt}
      />
    </div>
  );
}
