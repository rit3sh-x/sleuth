import { Link } from "@tanstack/react-router";

export const Mark = () => (
    <svg className="mark" width="26" height="26" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M5.5 8.5v4a6 6 0 0 0 6 6H13" className="course" strokeWidth="2.25" />
        <circle cx="5.5" cy="5" r="3.5" className="course" strokeWidth="2.25" />
        <path d="m16 15.5 6 6m0-6-6 6" stroke="currentColor" strokeWidth="2.5" />
    </svg>
);

export const BrandWithLink = () => (
    <div className="brand">
        <Mark />
        <div>
            <span>Sleuth</span>
            <Link to="/" activeOptions={{ exact: true }}>
                Reviews
            </Link>
        </div>
    </div>
);
