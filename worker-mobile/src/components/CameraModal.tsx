import React, { useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Modal, View, Pressable, Image, Platform } from 'react-native'
import { Text } from './ui/Text'
import { StatusBar } from 'expo-status-bar'
import { CameraView, useCameraPermissions } from 'expo-camera'
import { VideoView, useVideoPlayer } from 'expo-video'
import { cssInterop } from 'nativewind'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Capture } from '../types'
import { Button } from './ui/Button'
import { CameraTopBar, ReviewBar, Shutter, ShutterCaption, TorchButton, ZoomControl } from './CameraControls'
import { compressPhoto } from '../services/photoCompress'
import { isLowMemoryDevice } from '../utils/lowMemory'
import { stopVideos } from './LazyVideo'

/**
 * Videos are recorded at 480p (854 x 480 on Android, 640 x 480 on iPhone) and compressed by the
 * phone's hardware encoder while recording, at this bitrate: print text, colour and registration
 * stay readable, and a 60-second video is about 11 MB instead of about 30 MB at 720p. The video is
 * not compressed a second time on the phone; the backend only re-encodes it when that makes it
 * smaller (README "Photo and video storage").
 */
const VIDEO_BITRATE = 1_500_000
/** 16:9 480p on Android; iPhones only offer the 4:3 640 x 480 size at this level. */
const VIDEO_QUALITY = Platform.OS === 'ios' ? ('4:3' as const) : ('480p' as const)
/** Zoom steps of the - / + buttons, as a share of the phone's maximum zoom (0 = none). */
const ZOOM_STEP = 0.1

/**
 * Camera setups, tried in order until one opens: budget phones cannot run every combination of
 * preview and recording size. Photos: the size asked for (the camera takes the closest it has).
 * About 8 MP is still above the 3072 px that is stored and needs far less memory than a full sensor.
 */
const PHOTO_SETUPS: (string | undefined)[] = [undefined, '3264x2448', '1920x1440']
const VIDEO_SETUPS = [
  { quality: VIDEO_QUALITY, preview: undefined, bitrate: VIDEO_BITRATE },
  { quality: VIDEO_QUALITY, preview: '640x480', bitrate: VIDEO_BITRATE },
  // Last resort: the phone's own bitrate, for encoders that refuse a set one.
  { quality: VIDEO_QUALITY, preview: '640x480', bitrate: undefined }
] as const

/** Low-RAM phones start with the smaller frames. */
const FIRST_SETUP = isLowMemoryDevice ? 1 : 0
/** The setup that last opened on this phone: the next opening starts there. */
const workingSetup = { photo: FIRST_SETUP, video: FIRST_SETUP }

/** A camera that has not opened by then moves on to the next setup. */
const CAMERA_START_TIMEOUT_MS = 10_000
/** Closing a camera stops every camera in the app, so the next one starts only after this pause. */
const CAMERA_RESTART_GAP_MS = 600

cssInterop(CameraView, { className: 'style' })
cssInterop(VideoView, { className: 'style' })

interface Props {
  visible: boolean
  mode: 'photo' | 'video'
  maxVideoSeconds: number
  onCancel: () => void
  onDone: (capture: Capture) => void
}

const VideoReview: React.FC<{ uri: string }> = ({ uri }) => {
  const player = useVideoPlayer(uri, (p) => {
    p.loop = true
    p.play()
  })
  return <VideoView player={player} nativeControls contentFit="contain" className="flex-1" />
}

/**
 * Live camera only. There is no gallery or file picker on purpose:
 * every photo and video must be captured now.
 */
export const CameraModal: React.FC<Props> = ({ visible, mode, maxVideoSeconds, onCancel, onDone }) => {
  const insets = useSafeAreaInsets()
  const [permission, requestPermission] = useCameraPermissions()
  const cameraRef = useRef<CameraView>(null)
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [recording, setRecording] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const [result, setResult] = useState<Capture | null>(null)
  /** Why the last photo or video failed, shown over the camera until the next try. */
  const [failure, setFailure] = useState<string | null>(null)
  /** The setup being tried after a failure; null: the one that last worked. */
  const [setup, setSetup] = useState<number | null>(null)
  /** The old camera is being closed before the next setup starts. */
  const [restarting, setRestarting] = useState(false)
  /** No setup opened. */
  const [cameraError, setCameraError] = useState(false)
  /** The phone's own reason, shown small so a screenshot tells what went wrong. */
  const [cameraDetail, setCameraDetail] = useState<string | null>(null)
  /** Torch (flashlight) on; phones without one ignore it. */
  const [torch, setTorch] = useState(false)
  /** Share of the phone's maximum zoom, 0 to 1. */
  const [zoom, setZoom] = useState(0)
  const startedAt = useRef(0)
  const activeSetup = setup ?? workingSetup[mode]
  const video = VIDEO_SETUPS[activeSetup]

  useEffect(() => {
    // Every opening starts with the torch off and no zoom.
    setTorch(false)
    setZoom(0)
    // A failure from the last time the camera was open is not shown again.
    setFailure(null)
    setCameraError(false)
    setCameraDetail(null)
    setRestarting(false)
    setSetup(null)
    if (visible) {
      // A video left playing holds a decoder that a low-end phone's camera may need.
      stopVideos()
    } else {
      setResult(null)
      setRecording(false)
      setElapsed(0)
      setReady(false)
    }
  }, [visible])

  useEffect(() => {
    if (!recording) return
    const timer = setInterval(() => setElapsed((Date.now() - startedAt.current) / 1000), 500)
    return () => clearInterval(timer)
  }, [recording])

  const restartCamera = (next: number) => {
    setReady(false)
    setSetup(next)
    setRestarting(true)
  }

  useEffect(() => {
    if (!restarting) return
    const timer = setTimeout(() => setRestarting(false), CAMERA_RESTART_GAP_MS)
    return () => clearTimeout(timer)
  }, [restarting])

  const cameraFailed = (reason: string) => {
    setReady(false)
    setCameraDetail(reason.replace(/^Camera could not be started.*?: /, ''))
    const count = mode === 'photo' ? PHOTO_SETUPS.length : VIDEO_SETUPS.length
    if (activeSetup + 1 < count) restartCamera(activeSetup + 1)
    else setCameraError(true)
  }

  const retryCamera = () => {
    setCameraError(false)
    setFailure(null)
    workingSetup[mode] = FIRST_SETUP
    restartCamera(FIRST_SETUP)
  }

  // Some phones never report an error: a camera still not open after a while counts as failed.
  useEffect(() => {
    if (!visible || !permission?.granted || result || ready || cameraError || restarting) return
    const timer = setTimeout(() => cameraFailed('The camera did not respond in time.'), CAMERA_START_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [visible, permission?.granted, result, ready, cameraError, restarting, activeSetup])

  const takePhoto = async () => {
    if (!cameraRef.current || busy) return
    setBusy(true)
    setFailure(null)
    try {
      const capturedAt = new Date().toISOString()
      // Taken at high quality and compressed once, to the size that is stored.
      const photo = await cameraRef.current.takePictureAsync({ quality: 0.92 })
      if (photo?.uri) setResult(await compressPhoto({ uri: photo.uri, capturedAt }, { width: photo.width, height: photo.height }))
    } catch (err) {
      if (__DEV__) console.error('Camera capture error', err)
      setFailure('The photo could not be taken. Hold the phone steady and try again.')
    } finally {
      setBusy(false)
    }
  }

  const startRecording = async () => {
    if (!cameraRef.current || recording) return
    const capturedAt = new Date().toISOString()
    startedAt.current = Date.now()
    setElapsed(0)
    setRecording(true)
    setFailure(null)
    try {
      // Resolves when stopRecording() is called or the time limit is reached.
      // H.264 on iPhones too (plays everywhere); needed there for the bitrate to apply.
      const video = await cameraRef.current.recordAsync({ maxDuration: maxVideoSeconds, ...(Platform.OS === 'ios' ? { codec: 'avc1' as const } : {}) })
      const durationSeconds = Math.min((Date.now() - startedAt.current) / 1000, maxVideoSeconds)
      if (video?.uri) setResult({ uri: video.uri, capturedAt, durationSeconds: Math.round(durationSeconds) })
    } catch (err) {
      if (__DEV__) console.error('Video recording error', err)
      setFailure('The video could not be recorded. Please try again; if it keeps failing, close the camera and open it again.')
    } finally {
      setRecording(false)
    }
  }

  const stopRecording = () => cameraRef.current?.stopRecording()

  const cancel = () => {
    if (recording) stopRecording()
    onCancel()
  }

  const isPhoto = mode === 'photo'

  let content: React.ReactNode
  if (!permission) {
    content = <View className="flex-1 bg-black" />
  } else if (!permission.granted) {
    content = (
      <View className="flex-1 bg-canvas px-8" style={{ paddingTop: insets.top, paddingBottom: insets.bottom + 24 }}>
        <Pressable onPress={onCancel} className="h-12 justify-center self-start active:opacity-50">
          <Text className="text-[17px] text-accent">Cancel</Text>
        </Pressable>
        <View className="flex-1 items-center justify-center">
          <Text className="text-center text-[22px] font-semibold text-ink">Allow the camera</Text>
          <Text className="mt-2 text-center text-[17px] leading-[24px] text-ink-muted">
            The camera is needed to take the photo or video for this check.
          </Text>
        </View>
        <Button label="Allow Camera" onPress={requestPermission} />
      </View>
    )
  } else if (result) {
    content = (
      <View className="flex-1 bg-black" style={{ paddingTop: insets.top }}>
        {isPhoto ? (
          <Image source={{ uri: result.uri }} className="flex-1" resizeMode="contain" resizeMethod="resize" />
        ) : (
          <VideoReview uri={result.uri} />
        )}
        <View style={{ paddingBottom: insets.bottom + 16 }}>
          <ReviewBar
            isPhoto={isPhoto}
            onRetake={() => {
              // The camera opens again from the start: the shutter waits until it is ready.
              setReady(false)
              setResult(null)
            }}
            onUse={() => onDone(result)}
          />
        </View>
      </View>
    )
  } else {
    content = (
      <View className="flex-1 bg-black">
        {cameraError || restarting ? (
          <View className="flex-1" />
        ) : (
          <CameraView
            ref={cameraRef}
            className="flex-1"
            facing="back"
            mode={isPhoto ? 'picture' : 'video'}
            pictureSize={Platform.OS !== 'android' ? undefined : isPhoto ? PHOTO_SETUPS[activeSetup] : video.preview}
            videoQuality={video.quality}
            videoBitrate={video.bitrate}
            enableTorch={torch}
            zoom={zoom}
            mute
            onCameraReady={() => {
              workingSetup[mode] = activeSetup
              setCameraDetail(null)
              setReady(true)
            }}
            onMountError={(event) => cameraFailed(event.message)}
          />
        )}

        {!ready ? (
          <View className="absolute bottom-0 left-0 right-0 top-0 items-center justify-center px-8" accessibilityLiveRegion="polite">
            {cameraError ? (
              <>
                <Text className="text-center text-[20px] font-semibold text-white">The camera could not open</Text>
                <Text className="mt-2 text-center text-[16px] leading-[22px] text-white">
                  Close other apps that may be using the camera, then try again.
                </Text>
                {cameraDetail ? (
                  <Text className="mt-2 text-center text-[12px] leading-[16px] text-white/70" numberOfLines={3}>
                    {cameraDetail}
                  </Text>
                ) : null}
                <View className="mt-5 self-stretch">
                  <Button label="Try Again" onPress={retryCamera} />
                </View>
              </>
            ) : (
              <>
                <ActivityIndicator size="large" color="#fff" />
                <Text className="mt-3 text-[16px] text-white">Starting camera…</Text>
              </>
            )}
          </View>
        ) : null}

        {/* Top bar over the preview */}
        <View className="absolute left-0 right-0 top-0 bg-black/40" style={{ paddingTop: insets.top }}>
          <CameraTopBar
            title={isPhoto ? 'Take Photo' : 'Record Video'}
            recording={recording}
            elapsed={elapsed}
            maxSeconds={maxVideoSeconds}
            onCancel={cancel}
            right={ready && !cameraError ? <TorchButton on={torch} onPress={() => setTorch((t) => !t)} /> : null}
          />
        </View>

        {/* Shutter */}
        <View className="absolute bottom-0 left-0 right-0 items-center bg-black/40 pt-5" style={{ paddingBottom: insets.bottom + 20 }}>
          {failure ? (
            <View className="mx-5 mb-4 self-stretch rounded-xl bg-black/70 px-4 py-3" accessibilityLiveRegion="polite">
              <Text className="text-center text-[15px] leading-[20px] text-white">{failure}</Text>
            </View>
          ) : null}
          {cameraError ? null : (
            <>
              {ready ? (
                <ZoomControl
                  zoom={zoom}
                  onOut={() => setZoom((z) => Math.max(0, Math.round((z - ZOOM_STEP) * 10) / 10))}
                  onIn={() => setZoom((z) => Math.min(1, Math.round((z + ZOOM_STEP) * 10) / 10))}
                />
              ) : null}
              {isPhoto ? (
                <Shutter kind="photo" label="Capture Photo" onPress={takePhoto} disabled={!ready || busy} />
              ) : recording ? (
                <Shutter kind="stop" label="Stop" onPress={stopRecording} />
              ) : (
                <Shutter kind="record" label="Record Video" onPress={startRecording} disabled={!ready} />
              )}
              <ShutterCaption
                text={isPhoto ? (busy ? 'Saving photo…' : 'Photo') : recording ? 'Tap to stop' : `Up to ${maxVideoSeconds} seconds`}
              />
            </>
          )}
        </View>
      </View>
    )
  }

  return (
    <Modal visible={visible} animationType={isLowMemoryDevice ? 'none' : 'slide'} presentationStyle="fullScreen" onRequestClose={cancel}>
      <StatusBar style={permission?.granted ? 'light' : 'dark'} />
      {content}
    </Modal>
  )
}
