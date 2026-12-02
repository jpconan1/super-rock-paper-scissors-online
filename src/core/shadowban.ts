export function queueLane(shadowbanned: boolean): 'public' | 'shadow' {
  return shadowbanned ? 'shadow' : 'public';
}

export function visibleToViewer(playerId: string, viewerId: string, shadowbannedIds: ReadonlySet<string>): boolean {
  return playerId === viewerId || !shadowbannedIds.has(playerId);
}
