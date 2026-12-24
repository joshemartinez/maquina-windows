import { Package } from "lucide-react";
import { useAppImageIcon } from "../../lib/appImageIcons";

export function AppImageIcon({ path, className }: { path?: string; className: string }) {
  const icon = useAppImageIcon(path);
  return icon ? <img src={icon} alt="" draggable={false} data-appimage-icon="" className={`${className} object-contain`} />
    : <Package className={className} />;
}
