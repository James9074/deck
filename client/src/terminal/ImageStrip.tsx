// The newest images of a session, beside its terminal. They arrive in a line of fixed height, so nothing moves.

import { memo, useMemo } from 'react';
import { useMade } from '../lib/feeds.ts';
import { Thumb } from '../ui/Thumb.tsx';
import { newestImages } from './text.ts';

export interface ImageStripProps { host: string; sid: string }

export const ImageStrip = memo(function ImageStrip({ host, sid }: ImageStripProps) {
  const { media } = useMade(host, sid);
  const { items, shown } = useMemo(() => newestImages(media, 5), [media]);
  if (!shown.length) return null;
  return (
    <div className="tm-images" role="group" aria-label="Images" data-nodrag>
      {shown.map((m, i) => <Thumb key={m.path ?? m.id} host={host} media={m} items={items} index={items.length - shown.length + i} size="line" />)}
    </div>
  );
});
