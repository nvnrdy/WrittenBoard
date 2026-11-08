/**
 * Official OBS Studio input setting keys for WrittenBoard sources.
 * image_source → file / unload (plugins/image-source/image-source.c)
 * ffmpeg_source → local_file / is_local_file / looping / … (obs-ffmpeg source)
 */

export const ImageInputSettings = {
  file: 'file',
  unload: 'unload',
} as const

export const MediaInputSettings = {
  localFile: 'local_file',
  isLocalFile: 'is_local_file',
  looping: 'looping',
  restartOnActivate: 'restart_on_activate',
  clearOnMediaEnd: 'clear_on_media_end',
} as const

/** Blank image_source so nothing can paint after hide / restart. */
export function blankImageSettings() {
  return { [ImageInputSettings.file]: '', [ImageInputSettings.unload]: true }
}

/** Point image_source at a local PNG/JPEG path. */
export function imageFileSettings(filePath: string) {
  return { [ImageInputSettings.file]: filePath, [ImageInputSettings.unload]: false }
}

/** Blank ffmpeg_source (Media Source) path; keep local-file mode, never loop. */
export function blankMediaSettings() {
  return {
    [MediaInputSettings.isLocalFile]: true,
    [MediaInputSettings.localFile]: '',
    [MediaInputSettings.looping]: false,
  }
}

/** Point Media Source at a prepared local file (looping always off). */
export function mediaFileSettings(filePath: string) {
  return {
    [MediaInputSettings.isLocalFile]: true,
    [MediaInputSettings.localFile]: filePath,
    [MediaInputSettings.looping]: false,
    [MediaInputSettings.restartOnActivate]: true,
    [MediaInputSettings.clearOnMediaEnd]: false,
  }
}
