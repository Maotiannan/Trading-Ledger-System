'use client';

import React, { useState } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { cn } from '@/lib/utils';

export type ResponsiveFilterCardProps = {
  testIdPrefix: string;
  filterLabel: string;
  renderSearch: () => React.ReactNode;
  renderFilters: () => React.ReactNode;
  renderActions?: () => React.ReactNode;
  renderMobileSearchAction?: () => React.ReactNode;
};

export function ResponsiveFilterCard({
  testIdPrefix,
  filterLabel,
  renderSearch,
  renderFilters,
  renderActions,
  renderMobileSearchAction,
}: ResponsiveFilterCardProps) {
  const [mobileExpanded, setMobileExpanded] = useState(false);

  const filterContentClassName = cn(
    'grid-cols-1 gap-3 @min-[28rem]/filters:grid-cols-2 @min-[40rem]/filters:grid-cols-3 @min-[69rem]/filters:grid-cols-6',
    mobileExpanded ? 'mt-3 grid @min-[28rem]/filters:mt-0' : 'hidden @min-[28rem]/filters:grid',
  );

  return (
    <Card className="min-w-0 gap-0 py-3 sm:py-4">
      <CardContent className="@container/filters min-w-0 px-3 sm:px-4">
        <div
          data-testid={`${testIdPrefix}-mobile-filter-bar`}
          className="flex items-center gap-2 @min-[28rem]/filters:hidden"
        >
          <div className="min-w-0 flex-1">{renderSearch()}</div>
          {renderMobileSearchAction?.()}
          <Button
            type="button"
            variant="outline"
            aria-label={filterLabel}
            aria-expanded={mobileExpanded}
            aria-controls={`${testIdPrefix}-mobile-filter-content`}
            onClick={() => setMobileExpanded((value) => !value)}
          >
            <SlidersHorizontal className="h-4 w-4" />
            {filterLabel}
          </Button>
        </div>

        <div
          id={`${testIdPrefix}-mobile-filter-content`}
          data-testid={`${testIdPrefix}-mobile-filter-content`}
          data-expanded={mobileExpanded ? 'true' : 'false'}
          className={filterContentClassName}
        >
          <div className="hidden min-w-0 @min-[28rem]/filters:block">{renderSearch()}</div>
          {renderFilters()}
          {renderActions && <div className="col-span-full min-w-0">{renderActions()}</div>}
        </div>
      </CardContent>
    </Card>
  );
}
