import dayjs from 'dayjs'

import type { Photo } from './resources/photos'

export const menuOpen = () => Boolean(document.querySelector('[role="menu"]'))

export const itemCount = (count: number) => (count === 1 ? __('1 item') : __('{0} items', [count]))

export const UNREAD = 'unread'
export const isUnread = (photo: Photo) => photo.metadata === null

// Keep pagination in server coordinates and sort the loaded set using the grid's date parser.
const times = new Map<string, number>()
export function timeOf({ taken }: Pick<Photo, 'taken'>) {
  let time = times.get(taken)
  if (time === undefined) times.set(taken, (time = dayjs(taken).valueOf()))
  return time
}

export function captureOrder(rows: Photo[]) {
  return rows
    .map((row) => ({ row, time: timeOf(row) }))
    .sort((a, b) => b.time - a.time)
    .map(({ row }) => row)
}

type Day = { key: string; label: string; month: string; recent: boolean }
let days = { today: '', known: new Map<string, Day>() }
function dayOf(value: string) {
  const today = new Date().toDateString()
  if (days.today !== today) days = { today, known: new Map() }
  let day = days.known.get(value)
  if (!day) {
    const date = dayjs(value)
    day = { key: date.format('YYYY-MM-DD'), label: dayLabel(date), month: date.format('MMMM YYYY'), recent: isRecent(date) }
    days.known.set(value, day)
  }
  return day
}

export function dayGroups(photos: Photo[], groupBy?: 'taken' | 'added', monthHeaders?: boolean) {
  const result: { key: string; label: string; month: string | null; photos: Photo[] }[] = []
  const unread = groupBy === 'added' ? [] : photos.filter(isUnread)
  if (unread.length) result.push({ key: UNREAD, label: __('Reading dates…'), month: null, photos: unread })
  let previousMonth = ''
  for (const photo of photos) {
    if (unread.length && isUnread(photo)) continue
    const { key, label, month, recent } = dayOf((groupBy === 'added' && photo.added) || photo.taken)
    let group = result[result.length - 1]
    if (!group || group.key !== key) {
      group = {
        key,
        label,
        month: monthHeaders && month !== previousMonth && !recent ? month : null,
        photos: [],
      }
      previousMonth = month
      result.push(group)
    }
    group.photos.push(photo)
  }
  return result
}

function isRecent(date: dayjs.Dayjs) {
  return dayjs().diff(date, 'day') < 7
}

function dayLabel(date: dayjs.Dayjs) {
  const today = dayjs().startOf('day')
  const diff = today.diff(date.startOf('day'), 'day')
  if (diff === 0) return __('Today')
  if (diff === 1) return __('Yesterday')
  if (diff < 7) return date.format('dddd')
  return date.year() === today.year() ? date.format('ddd, D MMM') : date.format('ddd, D MMM YYYY')
}
export const fitStyle = (photo: Pick<Photo, 'width' | 'height'>) =>
  photo.width && photo.height
    ? {
        aspectRatio: `${photo.width} / ${photo.height}`,
        width: `min(100cqw, 100cqh * ${photo.width / photo.height})`,
      }
    : undefined
export function sharedWith(album: { general: 'public' | 'site' | null; people?: number }) {
  const people = album.people === 1 ? __('1 person') : __('{0} people', [album.people])
  if (!album.people)
    return album.general === 'public'
      ? __('Anyone with the link')
      : album.general === 'site'
        ? __('Everyone on this site')
        : ''
  if (album.general === 'public') return __('{0} and anyone with the link', [people])
  if (album.general === 'site') return __('{0} and everyone on this site', [people])
  return __('Shared with {0}', [people])
}

export const isComputer = () =>
  window.matchMedia('(min-width: 768px) and (hover: hover) and (pointer: fine)').matches &&
  !(navigator.maxTouchPoints > 1 && /Mac/.test(navigator.platform))
