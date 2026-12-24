import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC = 'poof:isPublic';
/** Marks a route as reachable without an owner session. */
export const Public = () => SetMetadata(IS_PUBLIC, true);
