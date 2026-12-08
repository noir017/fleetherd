import { SidebarPart, type SidebarPartOptions } from './sidebar-part.js';

export type SecondaryPartOptions = Omit<SidebarPartOptions, 'position'>;

export class SecondaryPart extends SidebarPart {
  constructor(options: SecondaryPartOptions = {}) {
    super({ ...options, position: 'secondary' });
  }
}
