import React, { useEffect, useState } from 'react'
import { Pressable, View } from 'react-native'
import { VideoView, useVideoPlayer, type VideoContentFit } from 'expo-video'
import { cssInterop } from 'nativewind'
import { Text } from './ui/Text'
import { Icon } from './ui/Icon'

cssInterop(VideoView, { className: 'style' })

interface Props {
  uri: string
  contentFit?: VideoContentFit
  className?: string
}

/** The video playing now, if any. A phone has few video decoders, and the camera needs them too. */
const playing = new Set<() => void>()

/** Closes any video that is playing (before the camera opens, or another video starts). */
export const stopVideos = () => {
  for (const stop of [...playing]) stop()
}

const Player: React.FC<Required<Props>> = ({ uri, contentFit, className }) => {
  const player = useVideoPlayer(uri, (p) => {
    p.loop = false
    p.play()
  })
  return <VideoView player={player} nativeControls contentFit={contentFit} className={className} />
}

/** A video that takes no decoder or memory until the worker taps it. */
export const LazyVideo: React.FC<Props> = ({ uri, contentFit = 'contain', className = 'h-56 w-full bg-black' }) => {
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (!open) return
    const stop = () => setOpen(false)
    playing.add(stop)
    return () => {
      playing.delete(stop)
    }
  }, [open])

  if (open) return <Player uri={uri} contentFit={contentFit} className={className} />
  return (
    <Pressable
      onPress={() => {
        stopVideos()
        setOpen(true)
      }}
      accessibilityRole="button"
      accessibilityLabel="Play video"
      className={`items-center justify-center active:opacity-80 ${className}`}
    >
      <View className="h-14 w-14 items-center justify-center rounded-full bg-white/20">
        <Icon name="play" size={26} color="white" />
      </View>
      <Text className="mt-2 text-[14px] font-medium text-white">Tap to play</Text>
    </Pressable>
  )
}
