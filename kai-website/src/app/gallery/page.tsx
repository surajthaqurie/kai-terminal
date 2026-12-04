import { GalleryPage } from '../../views/Gallery';
import { metadataFor } from '../../lib/seo';
import { getScreens } from '../../lib/screens';

export const metadata = metadataFor('/gallery');

export default function Page() {
  return <GalleryPage screens={getScreens()} />;
}
