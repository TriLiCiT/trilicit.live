// Wait until the browser fully parses the HTML
document.addEventListener('DOMContentLoaded', () => {
    
    // ==========================================
    // 1. GLOBAL DROPDOWN INTERACTION LOGIC
    // ==========================================
    const dropdownBtn = document.getElementById('dropdownBtn');
    const dropdownMenu = document.getElementById('dropdownMenu');

    if (dropdownBtn && dropdownMenu) {
        // Toggle the dropdown menu when the button is clicked
        dropdownBtn.addEventListener('click', (event) => {
            event.stopPropagation(); // Stops the click from instantly bubble-closing the menu
            dropdownMenu.classList.toggle('show');
        });

        // Close the dropdown menu if the user clicks anywhere else outside of it
        document.addEventListener('click', (event) => {
            if (!dropdownBtn.contains(event.target) && !dropdownMenu.contains(event.target)) {
                dropdownMenu.classList.remove('show');
            }
        });
    }

    // ==========================================
    // 2. UPLOAD PAGE FUNCTIONALITY LOGIC
    // ==========================================
    const dropZone = document.getElementById('dropZone');
    const fileInput = document.getElementById('fileInput');
    const fileListSection = document.getElementById('fileListSection');
    const fileList = document.getElementById('fileList');
    const submitUploadBtn = document.getElementById('submitUploadBtn');

    // Only run this block if we are actually on the upload page
    if (dropZone && fileInput) {
        let selectedFiles = [];

        // Clicking the container triggers the hidden file browser input
        dropZone.addEventListener('click', () => fileInput.click());

        fileInput.addEventListener('change', (e) => {
            handleFiles(e.target.files);
        });

        // Drag and Drop Visual States
        ['dragenter', 'dragover'].forEach(eventName => {
            dropZone.addEventListener(eventName, (e) => {
                e.preventDefault();
                dropZone.classList.add('dragover');
            }, false);
        });

        ['dragleave', 'drop'].forEach(eventName => {
            dropZone.addEventListener(eventName, (e) => {
                e.preventDefault();
                dropZone.classList.remove('dragover');
            }, false);
        });

        // Drop handling
        dropZone.addEventListener('drop', (e) => {
            const dt = e.dataTransfer;
            handleFiles(dt.files);
        });

        function handleFiles(files) {
            selectedFiles = [...files]; // Store file reference array
            
            if (selectedFiles.length > 0) {
                fileList.innerHTML = ''; // Clean old markup
                fileListSection.style.display = 'block';

                selectedFiles.forEach(file => {
                    const li = document.createElement('li');
                    li.className = 'file-item';
                    // Convert bytes to readable KB format
                    const fileSizeKB = (file.size / 1024).toFixed(1);
                    li.innerHTML = `<span>📄 ${file.name}</span> <strong>${fileSizeKB} KB</strong>`;
                    fileList.appendChild(li);
                });
            }
        }

        // Action when pressing "Upload to Cloudflare"
        if (submitUploadBtn) {
            submitUploadBtn.addEventListener('click', () => {
                alert(`TriLiCiT.Live Notification:\nPreparing to push ${selectedFiles.length} file(s) to Cloudflare!`);
                
                /* 
                   Dev Note: To connect this securely to Cloudflare R2 or Pages, 
                   you will eventually hook this event up to fetch() or an API endpoint 
                   using secure pre-signed URLs or a Cloudflare Worker proxy.
                */
            });
        }
    }
});