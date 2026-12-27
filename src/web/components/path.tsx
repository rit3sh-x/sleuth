import { Fragment } from "react";

export const Path = ({ text }: { text: string }) =>
    text.split("/").map((part, index) => (
        <Fragment key={index}>
            {index > 0 && (
                <>
                    /<wbr />
                </>
            )}
            {part}
        </Fragment>
    ));
