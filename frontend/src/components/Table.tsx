import React, { useState, useMemo } from 'react';
import { Search, ChevronLeft, ChevronRight, Inbox } from 'lucide-react';

interface Column<T> {
  header: string;
  accessor?: keyof T | string;
  render?: (row: T) => React.ReactNode;
}

interface TableProps<T> {
  columns: Column<T>[];
  data: T[];
  searchPlaceholder?: string;
  searchKeys?: (keyof T | string)[];
  loading?: boolean;
}

export function Table<T extends Record<string, any>>({
  columns,
  data,
  searchPlaceholder = 'Search records...',
  searchKeys = [],
  loading = false
}: TableProps<T>) {
  const [searchTerm, setSearchTerm] = useState('');
  const [currentPage, setCurrentPage] = useState(1);
  const itemsPerPage = 10;

  // Filter data based on search term
  const filteredData = useMemo(() => {
    if (!searchTerm || searchKeys.length === 0) return data;
    
    return data.filter(row => {
      return searchKeys.some(key => {
        const val = row[key as string];
        if (val === undefined || val === null) return false;
        return String(val).toLowerCase().includes(searchTerm.toLowerCase());
      });
    });
  }, [data, searchTerm, searchKeys]);

  // Reset page when search term changes
  React.useEffect(() => {
    setCurrentPage(1);
  }, [searchTerm]);

  // Paginated data
  const paginatedData = useMemo(() => {
    const startIndex = (currentPage - 1) * itemsPerPage;
    return filteredData.slice(startIndex, startIndex + itemsPerPage);
  }, [filteredData, currentPage]);

  const totalPages = Math.max(1, Math.ceil(filteredData.length / itemsPerPage));

  const handlePrevPage = () => {
    setCurrentPage(prev => Math.max(1, prev - 1));
  };

  const handleNextPage = () => {
    setCurrentPage(prev => Math.min(totalPages, prev + 1));
  };

  return (
    <div className="bg-white rounded-xl shadow-sm border border-gray-200 overflow-hidden flex flex-col">
      {/* Search Bar / Top controls */}
      <div className="p-3 sm:p-4 border-b border-gray-150 bg-gray-50 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
        {searchKeys.length > 0 ? (
          <div className="relative w-full sm:max-w-sm">
            <Search className="absolute left-3 top-3 h-4 w-4 text-gray-400" />
            <input
              type="text"
              placeholder={searchPlaceholder}
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="pl-10 pr-4 py-2.5 sm:py-2 w-full text-base sm:text-sm bg-white border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-brand-primary focus:border-brand-primary"
            />
          </div>
        ) : (
          <div />
        )}
        <div className="text-xs text-gray-500 font-medium text-right sm:text-left">
          Showing {filteredData.length === 0 ? 0 : (currentPage - 1) * itemsPerPage + 1} - {Math.min(currentPage * itemsPerPage, filteredData.length)} of {filteredData.length} entries
        </div>
      </div>

      {/* Main Table */}
      <div className="overflow-x-auto scroll-touch">
        <table className="w-full text-xs sm:text-sm text-left text-gray-500">
          <thead className="text-[11px] sm:text-xs text-brand-secondary uppercase bg-emerald-50/50 border-b border-gray-200">
            <tr>
              {columns.map((col, idx) => (
                <th key={idx} scope="col" className="px-3 sm:px-6 py-3 sm:py-4 font-bold tracking-wider whitespace-nowrap">
                  {col.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {loading ? (
              <tr>
                <td colSpan={columns.length} className="px-4 py-12 text-center">
                  <div className="inline-block animate-spin rounded-full h-8 w-8 border-4 border-brand-primary border-t-transparent"></div>
                  <p className="mt-2 text-sm text-gray-400 font-medium">Loading records...</p>
                </td>
              </tr>
            ) : paginatedData.length === 0 ? (
              <tr>
                <td colSpan={columns.length} className="px-4 py-14 text-center">
                  <div className="flex flex-col items-center justify-center">
                    <Inbox className="h-10 sm:h-12 w-10 sm:w-12 text-gray-300 mb-2 sm:mb-3" />
                    <p className="text-sm sm:text-base font-semibold text-gray-500">No records found</p>
                    <p className="text-xs text-gray-400 mt-1">There is no data to display matching your criteria.</p>
                  </div>
                </td>
              </tr>
            ) : (
              paginatedData.map((row, rowIdx) => (
                <tr key={row.id ?? rowIdx} className="hover:bg-gray-50/60 transition-colors">
                  {columns.map((col, colIdx) => (
                    <td key={colIdx} className="px-3 sm:px-6 py-3 sm:py-4 text-gray-700 whitespace-nowrap">
                      {col.render 
                        ? col.render(row) 
                        : (col.accessor ? row[col.accessor as string] : '')}
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination Controls */}
      <div className="p-3 sm:p-4 border-t border-gray-150 bg-gray-50 flex items-center justify-between gap-2">
        <button
          onClick={handlePrevPage}
          disabled={currentPage === 1 || loading}
          className="flex items-center gap-1 px-3 sm:px-3.5 py-2 text-xs font-semibold text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors min-h-[40px]"
        >
          <ChevronLeft size={16} />
          <span>Previous</span>
        </button>

        <span className="text-xs font-medium text-gray-600 text-center truncate">
          Page {currentPage} of {totalPages}
        </span>

        <button
          onClick={handleNextPage}
          disabled={currentPage === totalPages || loading}
          className="flex items-center gap-1 px-3 sm:px-3.5 py-2 text-xs font-semibold text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors min-h-[40px]"
        >
          <span>Next</span>
          <ChevronRight size={16} />
        </button>
      </div>
    </div>
  );
}

export default Table;

