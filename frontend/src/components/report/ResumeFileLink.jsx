import { ArrowTopRightOnSquareIcon } from '@heroicons/react/24/outline';
import { buttonClasses } from '../ui/Button';
import Spinner from '../ui/Spinner';

/**
 * The link to the stored copy of a resume, in whichever state it is in.
 *
 * A report is shown as soon as its analysis is done, which can be before the
 * file has finished uploading to storage. So the link has three states, and a
 * fourth for old reports that simply have none:
 *
 *   stored  - the link
 *   pending - still uploading; the link appears when it lands
 *   failed  - the copy could not be stored; the same file can be uploaded again
 *   (none)  - nothing to show
 */
export default function ResumeFileLink({ url, status, label = 'PDF', variant = 'ghost', className = '' }) {
  if (url) {
    return (
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        className={buttonClasses({ variant, size: 'sm', className })}
      >
        {label} <ArrowTopRightOnSquareIcon className="h-3.5 w-3.5" />
      </a>
    );
  }

  if (status === 'pending') {
    return (
      <span className={`t-meta inline-flex items-center gap-2 ${className}`} role="status">
        <Spinner size={14} /> Saving file…
      </span>
    );
  }

  if (status === 'failed') {
    return (
      <span
        className={`t-meta ${className}`}
        title="The copy of your file couldn't be saved. Upload the same file again to attach it. It won't use a credit."
      >
        File not saved
      </span>
    );
  }

  return null;
}
